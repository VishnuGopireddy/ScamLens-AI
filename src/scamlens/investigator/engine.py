"""Investigation engine orchestrator powered by LangGraph (StateGraph + Send).

Coordinates evidence extraction, threat intelligence, RAG verification,
dynamic LangGraph Send() parallel fan-out/fan-in orchestration, evaluator coverage
checks, deterministic risk scoring, and actionable recommendations.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from scamlens.ai.factory import get_ai_client
from scamlens.ai.tools import ToolDispatcher
from scamlens.core.config import get_settings
from scamlens.core.models import (
    EvidenceItem,
    IncidentStage,
    InvestigationResult,
    InvestigationSubmission,
)
from scamlens.extractors.email import EmailMessage, extract_email_evidence
from scamlens.intelligence.client import ThreatIntelligenceClient
from scamlens.investigator.langgraph_orchestrator import (
    ProgressCallback,
    build_investigation_graph,
    build_orchestrator_prompt,
    deduplicate_evidence,
    emit_progress,
)
from scamlens.investigator.recommend import generate_recommendations
from scamlens.investigator.scorer import calculate_risk_and_verdict
from scamlens.rag.knowledge_base import RegionalKnowledgeBase

logger = logging.getLogger(__name__)

SUPPORTED_STRATEGIES = ("orchestrator",)

# Re-export for compatibility with existing imports (notebooks/tests)
_deduplicate_evidence = deduplicate_evidence


class ScamInvestigator:
    """Core multi-evidence scam investigation orchestrator backed by LangGraph."""

    def __init__(self):
        self.settings = get_settings()
        self.rag = RegionalKnowledgeBase()
        self.intel = ThreatIntelligenceClient(use_mock=self.settings.use_mock_intelligence)
        self.ai = get_ai_client()
        self.tool_dispatcher = ToolDispatcher(use_mock=self.settings.use_mock_intelligence)
        self.tool_dispatcher.intel = self.intel
        self.tool_dispatcher.rag = self.rag
        self.graph = build_investigation_graph()

    def _emit(
        self,
        on_progress: ProgressCallback,
        stage: str,
        message: str,
        detail: Optional[str] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> None:
        """Emit a structured live progress event if a callback is supplied."""
        emit_progress(on_progress, stage, message, detail=detail, data=data)

    def _build_orchestrator_prompt(
        self,
        cleaned_text: str,
        submission: InvestigationSubmission,
        detected_urls: List[str],
        email_msg: Optional[EmailMessage] = None,
    ) -> str:
        """Assemble a PII-sanitized incident briefing for the LangGraph Planner."""
        return build_orchestrator_prompt(
            cleaned_text, submission, detected_urls, email_msg=email_msg
        )

    def investigate_email(
        self,
        email_msg: EmailMessage,
        incident_stage: IncidentStage = IncidentStage.PRE_ACTION,
        strategy: str = "orchestrator",
        on_progress: ProgressCallback = None,
    ) -> InvestigationResult:
        """Run an end-to-end multi-evidence investigation on a parsed email."""
        self._validate_strategy(strategy)
        self._emit(
            on_progress,
            "email_forensics",
            f"Inspecting email headers & authentication: '{email_msg.subject}'",
            detail=(
                f"From: {email_msg.sender or email_msg.sender_email} | "
                f"SPF={email_msg.spf_status.upper()}, DKIM={email_msg.dkim_status.upper()}, "
                f"DMARC={email_msg.dmarc_status.upper()} | "
                f"{len(email_msg.extracted_urls)} URL(s), {len(email_msg.attachments)} attachment(s)"
            ),
            data={
                "email_id": email_msg.id,
                "subject": email_msg.subject,
                "sender": email_msg.sender,
                "spf": email_msg.spf_status,
                "dkim": email_msg.dkim_status,
                "dmarc": email_msg.dmarc_status,
                "urls": email_msg.extracted_urls,
            },
        )
        submission = email_msg.to_submission(incident_stage=incident_stage)
        email_evidence = extract_email_evidence(email_msg)
        self._emit(
            on_progress,
            "email_forensics_done",
            f"Email header forensics found {len(email_evidence)} indicator(s)",
            detail="; ".join(item.summary for item in email_evidence)
            if email_evidence
            else "No header spoofing or dangerous attachments flagged.",
        )
        return self._run_langgraph(
            submission,
            extra_evidence=email_evidence,
            email_msg=email_msg,
            on_progress=on_progress,
        )

    def investigate(
        self,
        submission: InvestigationSubmission,
        extra_evidence: Optional[List[EvidenceItem]] = None,
        strategy: str = "orchestrator",
        on_progress: ProgressCallback = None,
    ) -> InvestigationResult:
        """Run an end-to-end multi-evidence investigation using LangGraph Send() Fan-Out."""
        self._validate_strategy(strategy)
        return self._run_langgraph(
            submission, extra_evidence=extra_evidence, on_progress=on_progress
        )

    def _validate_strategy(self, strategy: str) -> None:
        if strategy not in SUPPORTED_STRATEGIES:
            raise ValueError(
                f"Unsupported investigation strategy '{strategy}'. "
                f"Choose from: {', '.join(SUPPORTED_STRATEGIES)}."
            )

    def _run_langgraph(
        self,
        submission: InvestigationSubmission,
        extra_evidence: Optional[List[EvidenceItem]] = None,
        email_msg: Optional[EmailMessage] = None,
        on_progress: ProgressCallback = None,
    ) -> InvestigationResult:
        """Execute the compiled LangGraph StateGraph + Send() Fan-Out/Fan-In pipeline."""
        # Keep ToolDispatcher aligned with any runtime overrides on self.intel / self.rag
        self.tool_dispatcher.intel = self.intel
        self.tool_dispatcher.rag = self.rag

        initial_state: Dict[str, Any] = {
            "submission": submission,
            "email_msg": email_msg,
            "extra_evidence": list(extra_evidence or []),
            "evidence_ledger": [],
            "tool_records": [],
            "provenance": [],
            "graph_trace": [],
            "planned_tasks": [],
            "followup_tasks": [],
            "iteration": 0,
            "llm_narrative": "",
            "llm_assessment": None,
        }
        final_state = self.graph.invoke(
            initial_state,
            config={
                "configurable": {
                    "settings": self.settings,
                    "rag": self.rag,
                    "intel": self.intel,
                    "ai": self.ai,
                    "tool_dispatcher": self.tool_dispatcher,
                    "on_progress": on_progress,
                    "scorer_fn": calculate_risk_and_verdict,
                    "recommend_fn": generate_recommendations,
                }
            },
        )
        return final_state["final_result"]
