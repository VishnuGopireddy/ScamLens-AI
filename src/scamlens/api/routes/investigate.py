"""Investigation API endpoint handlers (multimodal & email)."""

from __future__ import annotations

import base64
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from scamlens.api.routes.emails import get_gmail_email_message, get_local_email_message
from scamlens.core.config import get_settings
from scamlens.core.models import IncidentStage, InvestigationSubmission
from scamlens.core.time_utils import now_ist_hms
from scamlens.extractors.email import EmailAttachment, EmailMessage, parse_raw_email
from scamlens.investigator.engine import ProgressCallback, ScamInvestigator

_investigator = ScamInvestigator()
_ALLOWED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}


def reset_investigator() -> ScamInvestigator:
    """Recreate the shared ScamInvestigator so updated .env/settings take effect."""
    global _investigator
    _investigator = ScamInvestigator()
    return _investigator


def _parse_stage(stage_str: Any) -> IncidentStage:
    try:
        return IncidentStage(str(stage_str))
    except Exception:
        return IncidentStage.PRE_ACTION


def _materialize_uploaded_images(
    uploaded_images: List[Dict[str, Any]],
    temp_dir: Path,
) -> List[str]:
    """Decode base64-encoded uploaded screenshots to temporary files safely."""
    settings = get_settings()
    max_bytes = settings.max_image_upload_mb * 1024 * 1024
    saved_paths: List[str] = []

    for idx, item in enumerate(uploaded_images):
        if not isinstance(item, dict):
            continue
        raw_b64 = str(item.get("data_base64") or item.get("content") or "").strip()
        if not raw_b64:
            continue
        if "," in raw_b64 and raw_b64.lower().startswith("data:"):
            raw_b64 = raw_b64.split(",", 1)[1]

        try:
            decoded = base64.b64decode(raw_b64, validate=True)
        except Exception as exc:
            raise ValueError(f"Invalid base64 image payload for upload #{idx + 1}: {exc}") from exc

        if len(decoded) > max_bytes:
            raise ValueError(
                f"Uploaded image #{idx + 1} exceeds {settings.max_image_upload_mb} MB limit."
            )

        orig_name = Path(str(item.get("filename") or f"upload_{idx + 1}.png")).name
        ext = Path(orig_name).suffix.lower()
        if ext not in _ALLOWED_IMAGE_EXTS:
            ext = ".png"
        safe_path = temp_dir / f"img_{idx + 1}{ext}"
        safe_path.write_bytes(decoded)
        saved_paths.append(str(safe_path))

    return saved_paths


def handle_investigate_request(
    payload: Dict[str, Any],
    strategy: Optional[str] = None,
    on_progress: ProgressCallback = None,
) -> Dict[str, Any]:
    """Execute investigation for an incoming payload dictionary."""
    settings = get_settings()
    raw_text = payload.get("text")
    if isinstance(raw_text, str) and len(raw_text) > settings.max_text_input_chars:
        raise ValueError(
            f"Submitted text ({len(raw_text)} chars) exceeds {settings.max_text_input_chars} character limit."
        )

    stage = _parse_stage(payload.get("incident_stage", "PRE_ACTION"))
    resolved_strategy = (strategy or payload.get("strategy") or "orchestrator").lower()

    uploaded_images = payload.get("uploaded_images") or []
    explicit_paths = list(payload.get("image_paths", []) or [])

    if uploaded_images:
        with tempfile.TemporaryDirectory(prefix="scamlens_ui_") as tmp_dir:
            temp_paths = _materialize_uploaded_images(uploaded_images, Path(tmp_dir))
            submission = InvestigationSubmission(
                text=payload.get("text"),
                image_paths=explicit_paths + temp_paths,
                urls=payload.get("urls", []) or [],
                qr_payloads=payload.get("qr_payloads", []) or [],
                context_description=payload.get("context_description"),
                incident_stage=stage,
                user_region=payload.get("user_region", "IN"),
            )
            result = _investigator.investigate(
                submission, strategy=resolved_strategy, on_progress=on_progress
            )
            return result.to_dict()

    submission = InvestigationSubmission(
        text=payload.get("text"),
        image_paths=explicit_paths,
        urls=payload.get("urls", []) or [],
        qr_payloads=payload.get("qr_payloads", []) or [],
        context_description=payload.get("context_description"),
        incident_stage=stage,
        user_region=payload.get("user_region", "IN"),
    )

    result = _investigator.investigate(
        submission, strategy=resolved_strategy, on_progress=on_progress
    )
    return result.to_dict()


def _email_from_dict(data: Dict[str, Any]) -> EmailMessage:
    """Reconstruct an EmailMessage from an already-fetched/parsed email dictionary."""
    from email.utils import parseaddr

    sender = str(data.get("sender") or "")
    sender_name = str(data.get("sender_name") or "")
    sender_email = str(data.get("sender_email") or "")
    sender_domain = str(data.get("sender_domain") or "")
    if sender and not sender_email:
        parsed_name, parsed_addr = parseaddr(sender)
        sender_name = sender_name or parsed_name
        sender_email = parsed_addr
    if sender_email and not sender_domain and "@" in sender_email:
        sender_domain = sender_email.split("@")[-1].lower()

    reply_to = data.get("reply_to")
    reply_to_email = data.get("reply_to_email")
    if reply_to and not reply_to_email:
        _, reply_to_email = parseaddr(str(reply_to))

    attachments = [
        EmailAttachment(
            filename=str(a.get("filename") or "attachment"),
            mime_type=str(a.get("mime_type") or "application/octet-stream"),
            size_bytes=int(a.get("size_bytes") or 0),
        )
        for a in (data.get("attachments") or [])
        if isinstance(a, dict)
    ]

    body_text = str(data.get("email_content") or data.get("body_cleaned") or data.get("body_plain") or "")
    msg_id = str(data.get("id") or "parsed_email")
    return EmailMessage(
        id=msg_id,
        thread_id=str(data.get("thread_id") or msg_id),
        subject=str(data.get("subject") or "(No Subject)"),
        sender=sender,
        sender_name=sender_name,
        sender_email=sender_email,
        sender_domain=sender_domain,
        recipient=str(data.get("recipient") or ""),
        cc=str(data.get("cc") or ""),
        date=str(data.get("date") or data.get("time_of_email") or ""),
        reply_to=str(reply_to) if reply_to else None,
        reply_to_email=str(reply_to_email) if reply_to_email else None,
        spf_status=str(data.get("spf_status") or "unknown").lower(),
        dkim_status=str(data.get("dkim_status") or "unknown").lower(),
        dmarc_status=str(data.get("dmarc_status") or "unknown").lower(),
        body_plain=body_text,
        body_cleaned=body_text,
        extracted_urls=[str(u) for u in (data.get("extracted_urls") or []) if u],
        attachments=attachments,
    )


def handle_email_investigate_request(
    payload: Dict[str, Any],
    strategy: Optional[str] = None,
    on_progress: ProgressCallback = None,
) -> Dict[str, Any]:
    """Read, parse, and investigate an email from parsed payload, local dataset, Gmail, or raw MIME text."""
    source = str(payload.get("source") or "").strip().lower()
    if not source:
        raise ValueError("'source' is required ('parsed', 'gmail', 'local', or 'raw').")
    stage = _parse_stage(payload.get("incident_stage", "PRE_ACTION"))
    resolved_strategy = (strategy or payload.get("strategy") or "orchestrator").lower()

    def _emit(stage_name: str, message: str, detail: Optional[str] = None, data: Optional[Dict[str, Any]] = None) -> None:
        if on_progress is None:
            return
        event: Dict[str, Any] = {
            "stage": stage_name,
            "message": message,
            "timestamp": now_ist_hms(),
        }
        if detail:
            event["detail"] = detail
        if data is not None:
            event["data"] = data
        on_progress(event)

    email_msg: EmailMessage
    if source == "parsed":
        email_dict = payload.get("email")
        if not isinstance(email_dict, dict):
            raise ValueError("'email' object is required when source='parsed'.")
        email_msg = _email_from_dict(email_dict)
    elif source == "local":
        email_id = str(payload.get("email_id") or "").strip()
        if not email_id:
            raise ValueError("'email_id' is required when source='local'.")
        _emit(
            "reading_email",
            f"Reading email '{email_id}' from local dataset...",
            detail=f"Source: {payload.get('dataset_source') or 'default local dataset'}",
        )
        email_msg = get_local_email_message(email_id, source=payload.get("dataset_source"))
    elif source == "gmail":
        email_id = str(payload.get("email_id") or "").strip()
        if not email_id:
            raise ValueError("'email_id' is required when source='gmail'.")
        _emit(
            "reading_email",
            f"Connecting to Gmail REST API & reading message '{email_id}'...",
        )
        email_msg = get_gmail_email_message(email_id)
    elif source == "raw":
        raw_eml = str(payload.get("raw_eml") or "").strip()
        if not raw_eml:
            raise ValueError("'raw_eml' content is required when source='raw'.")
        _emit("reading_email", "Reading submitted RFC 5322 / .eml raw message...")
        email_msg = parse_raw_email(raw_eml, msg_id=payload.get("email_id") or "raw_ui_email")
    else:
        raise ValueError(
            f"Unsupported email source '{source}'. Expected 'parsed', 'gmail', 'local', or 'raw'."
        )

    _emit(
        "email_parsed",
        f"Parsed email: \"{email_msg.subject}\" from {email_msg.sender or email_msg.sender_email}",
        detail=(
            f"SPF={email_msg.spf_status.upper()} | DKIM={email_msg.dkim_status.upper()} | "
            f"DMARC={email_msg.dmarc_status.upper()} | URLs={len(email_msg.extracted_urls)} | "
            f"Attachments={len(email_msg.attachments)}"
        ),
        data={"email": email_msg.to_dict()},
    )

    result = _investigator.investigate_email(
        email_msg,
        incident_stage=stage,
        strategy=resolved_strategy,
        on_progress=on_progress,
    )
    return {
        "email": email_msg.to_dict(),
        "investigation": result.to_dict(),
    }
