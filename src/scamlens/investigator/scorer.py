"""Calibrated risk scorer and verdict decider.

Aligns with README §6.A (Verdict categories) & §6.B (Risk score).
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from scamlens.core.models import EvidenceItem, SeverityLevel, VerdictEnum

# Weight mapping for severity levels
_SEVERITY_WEIGHTS = {
    SeverityLevel.INFO: 0,
    SeverityLevel.LOW: 10,
    SeverityLevel.MEDIUM: 25,
    SeverityLevel.HIGH: 45,
    SeverityLevel.CRITICAL: 80,
}

_VERDICT_LOOKUP = {
    "likely scam": VerdictEnum.LIKELY_SCAM,
    "suspicious": VerdictEnum.SUSPICIOUS,
    "suspicious — further verification needed": VerdictEnum.SUSPICIOUS,
    "insufficient evidence": VerdictEnum.INSUFFICIENT_EVIDENCE,
    "no clear scam indicators found": VerdictEnum.NO_CLEAR_INDICATORS,
}


def _parse_verdict(raw_verdict: Any) -> Optional[VerdictEnum]:
    if not raw_verdict:
        return None
    val = str(raw_verdict).strip().lower()
    if val in _VERDICT_LOOKUP:
        return _VERDICT_LOOKUP[val]
    if "likely scam" in val or val == "scam":
        return VerdictEnum.LIKELY_SCAM
    if "suspicious" in val:
        return VerdictEnum.SUSPICIOUS
    if "insufficient" in val:
        return VerdictEnum.INSUFFICIENT_EVIDENCE
    if "no clear" in val or "safe" in val or "benign" in val:
        return VerdictEnum.NO_CLEAR_INDICATORS
    return None


def apply_guardrails_to_llm_assessment(
    evidence_items: List[EvidenceItem],
    has_meaningful_content: bool,
    llm_assessment: Dict[str, Any],
) -> Tuple[int, float, VerdictEnum, List[str], str]:
    """Clamp LLM-proposed score/verdict with deterministic security floors.

    Prevents prompt-injection or LLM underestimation when verified CRITICAL/HIGH
    evidence is present, while preserving LLM contextual nuance on ambiguous cases.
    """
    det_score, det_conf, det_verdict, det_uncertainties = calculate_risk_and_verdict(
        evidence_items, has_meaningful_content
    )
    if not has_meaningful_content:
        return det_score, det_conf, det_verdict, det_uncertainties, "deterministic_empty"

    try:
        raw_score = llm_assessment.get("risk_score")
        llm_score = max(0, min(100, int(round(float(raw_score))))) if raw_score is not None else det_score
    except (TypeError, ValueError):
        llm_score = det_score

    try:
        raw_conf = llm_assessment.get("confidence")
        llm_conf = max(0.0, min(1.0, float(raw_conf))) if raw_conf is not None else det_conf
    except (TypeError, ValueError):
        llm_conf = det_conf

    llm_verdict = _parse_verdict(llm_assessment.get("verdict"))

    has_critical = any(item.severity == SeverityLevel.CRITICAL for item in evidence_items)
    high_count = sum(1 for item in evidence_items if item.severity == SeverityLevel.HIGH)

    floored = False
    final_score = llm_score
    if has_critical or high_count >= 2:
        floor = 75 if has_critical else 70
        if final_score < floor:
            final_score = floor
            floored = True
    elif high_count == 1 or det_score >= 35:
        if final_score < 35:
            final_score = 35
            floored = True

    if final_score >= 70:
        final_verdict = VerdictEnum.LIKELY_SCAM
    elif final_score >= 35:
        final_verdict = VerdictEnum.SUSPICIOUS
    elif llm_verdict == VerdictEnum.INSUFFICIENT_EVIDENCE and final_score < 20:
        final_verdict = VerdictEnum.INSUFFICIENT_EVIDENCE
    else:
        final_verdict = VerdictEnum.NO_CLEAR_INDICATORS

    raw_unc = llm_assessment.get("uncertainties") or []
    merged_uncertainties: List[str] = []
    for item in list(raw_unc) + list(det_uncertainties):
        text = str(item).strip()
        if text and text not in merged_uncertainties:
            merged_uncertainties.append(text)
    if floored:
        merged_uncertainties.append(
            f"Deterministic security guardrail raised score from {llm_score}/100 to {final_score}/100 based on verified high-severity evidence."
        )

    mode = "llm_guardrailed_floored" if floored else "llm_guardrailed"
    return final_score, round(llm_conf, 2), final_verdict, merged_uncertainties, mode


def calculate_risk_and_verdict(
    evidence_items: List[EvidenceItem],
    has_meaningful_content: bool,
) -> Tuple[int, float, VerdictEnum, List[str]]:
    """Compute 0-100 risk score, confidence rating, verdict, and uncertainties.

    Returns:
        Tuple of (risk_score, confidence, verdict, uncertainties)
    """
    uncertainties: List[str] = []

    if not has_meaningful_content:
        return 0, 0.2, VerdictEnum.INSUFFICIENT_EVIDENCE, [
            "Input is empty or insufficient to perform an investigation."
        ]

    if not evidence_items:
        uncertainties.append(
            "No explicit threat indicators matched our heuristics, but newly formed scams may evade standard checks."
        )
        return 10, 0.6, VerdictEnum.NO_CLEAR_INDICATORS, uncertainties

    raw_score = sum(_SEVERITY_WEIGHTS.get(item.severity, 0) for item in evidence_items)
    # Cap risk score at 100
    risk_score = min(100, raw_score)

    has_critical = any(item.severity == SeverityLevel.CRITICAL for item in evidence_items)
    high_count = sum(1 for item in evidence_items if item.severity == SeverityLevel.HIGH)

    # Determine verdict based on objective thresholds
    if has_critical or risk_score >= 70 or high_count >= 2:
        verdict = VerdictEnum.LIKELY_SCAM
        confidence = 0.85
    elif risk_score >= 35 or high_count == 1:
        verdict = VerdictEnum.SUSPICIOUS
        confidence = 0.70
        uncertainties.append("Some suspicious indicators exist, but conclusive proof requires further channel verification.")
    else:
        verdict = VerdictEnum.NO_CLEAR_INDICATORS
        confidence = 0.65
        uncertainties.append("Absence of known scam signatures does not guarantee complete authenticity.")

    return risk_score, confidence, verdict, uncertainties

