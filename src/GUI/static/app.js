(() => {
  "use strict";

  const GMAIL_POLL_INTERVAL_SEC = 60;

  const state = {
    activeTab: "investigator",
    activeEmailSource: "local",
    uploadedImages: [], // [{ filename, data_base64, previewUrl }]
    emails: [],
    emailsBySource: { local: [], gmail: [] },
    loadedSources: { local: false, gmail: false },
    emailListLabels: { local: "Local Dataset", gmail: "Live Gmail" },
    selectedEmail: null,
    samples: [],
    architecture: null,
    selectedComponentId: "orchestrator",
    selectedToolName: null,
    currentFindings: [],
    evidenceFilter: "ALL",
    timerInterval: null,
    startTimeMs: 0,
    gmailReady: false,
    gmailConnectedEmail: null,
    isScanning: false,
    polledGmailIds: new Set(),
    gmailPollTickId: null,
    gmailPollNextInSec: GMAIL_POLL_INTERVAL_SEC,
    gmailLastPollNote: "",
    gmailNewAlertCount: 0,
    forceRescanOnFetch: false,
  };

  // ---------------------------------------------------------------------------
  // Utilities & SSE Streaming
  // ---------------------------------------------------------------------------
  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatIstTime(date = new Date()) {
    try {
      const formatted = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(date);
      return `${formatted} IST`;
    } catch {
      const utcMs = date.getTime() + date.getTimezoneOffset() * 60000;
      const ist = new Date(utcMs + 330 * 60000);
      return `${ist.toISOString().slice(11, 19)} IST`;
    }
  }

  function formatIstDateTime(rawDate) {
    if (!rawDate) return "Unknown time";
    const parsed = new Date(rawDate);
    if (Number.isNaN(parsed.getTime())) return String(rawDate);
    try {
      const formatted = new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(parsed);
      return `${formatted} IST`;
    } catch {
      const ist = new Date(parsed.getTime() + 330 * 60000);
      return `${ist.toISOString().replace("T", " ").slice(0, 19)} IST`;
    }
  }

  function getStrategy() {
    return "orchestrator";
  }

  function mountResultsTemplate(slotId) {
    const slot = document.getElementById(slotId);
    const tpl = document.getElementById("resultsWorkspaceTemplate");
    // Move existing results-stack if already initialized, or clone template once
    let existing = document.querySelector(".results-stack");
    if (!existing) {
      slot.appendChild(tpl.content.cloneNode(true));
    } else if (existing.parentElement !== slot) {
      slot.appendChild(existing);
    }
  }

  function startLiveTimer() {
    stopLiveTimer();
    state.startTimeMs = performance.now();
    const timerPill = document.getElementById("liveTimerPill");
    const dot = document.getElementById("livePulseDot");
    if (dot) {
      dot.className = "pulse-dot active";
    }
    state.timerInterval = setInterval(() => {
      if (!timerPill) return;
      const secs = ((performance.now() - state.startTimeMs) / 1000).toFixed(1);
      timerPill.textContent = `${secs}s`;
    }, 100);
  }

  function stopLiveTimer(finalState = "done") {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
    const timerPill = document.getElementById("liveTimerPill");
    if (timerPill && state.startTimeMs) {
      const secs = ((performance.now() - state.startTimeMs) / 1000).toFixed(2);
      timerPill.textContent = `${secs}s`;
    }
    const dot = document.getElementById("livePulseDot");
    if (dot) {
      dot.className = `pulse-dot ${finalState}`;
    }
  }

  function resetLiveFeed(subtitleText) {
    const feed = document.getElementById("liveStatusFeed");
    const snapshot = document.getElementById("liveEmailSnapshot");
    const report = document.getElementById("reportContainer");
    const subtitle = document.getElementById("liveStageSubtitle");
    if (feed) feed.innerHTML = "";
    if (snapshot) {
      snapshot.innerHTML = "";
      snapshot.classList.add("hidden");
    }
    if (report) report.classList.add("hidden");
    if (subtitle) subtitle.textContent = subtitleText || "Running investigation...";
  }

  const _LLM_STAGES = new Set([
    "orchestrator_start",
    "orchestrator_turn",
    "llm_call_done",
    "llm_retry",
    "evaluator_check",
    "analyzing_image",
    "image_analyzed",
  ]);

  function formatInlineMarkdown(raw) {
    return escapeHtml(raw)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }

  function renderToolCallCardHtml(rawJson) {
    try {
      const parsed = JSON.parse(rawJson.trim());
      const name = parsed.name || "tool_call";
      const args = parsed.arguments && typeof parsed.arguments === "object"
        ? parsed.arguments
        : {};
      const argRows = Object.entries(args)
        .map(([k, v]) => {
          const valStr = typeof v === "string" ? v : JSON.stringify(v);
          return `<div class="summary-tool-arg"><span class="summary-tool-key">${escapeHtml(k)}</span><code>${escapeHtml(valStr)}</code></div>`;
        })
        .join("");
      return `
        <div class="summary-tool-card">
          <div class="summary-tool-head">
            <span class="badge badge-info">TOOL CALL</span>
            <strong class="summary-tool-name">${escapeHtml(name)}</strong>
          </div>
          ${argRows ? `<div class="summary-tool-args">${argRows}</div>` : ""}
        </div>
      `;
    } catch {
      return `<pre class="tech-pre">${escapeHtml(rawJson.trim())}</pre>`;
    }
  }

  function formatReportSummaryHtml(summary) {
    let text = String(summary || "");
    const specialBlocks = [];

    // Extract <think>...</think> blocks into collapsible reasoning boxes
    text = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
      const token = `@@SCAMLENS_BLOCK_${specialBlocks.length}@@`;
      specialBlocks.push(
        `<details class="summary-think-box"><summary>Model Reasoning</summary><pre class="tech-pre">${escapeHtml(inner.trim())}</pre></details>`
      );
      return `\n${token}\n`;
    });

    // Extract <tool_call>...</tool_call> (and trailing unclosed <tool_call>) into styled cards
    text = text.replace(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/gi, (_, inner) => {
      const trimmed = inner.trim();
      if (!trimmed) return "";
      const token = `@@SCAMLENS_BLOCK_${specialBlocks.length}@@`;
      specialBlocks.push(renderToolCallCardHtml(trimmed));
      return `\n${token}\n`;
    });

    const lines = text.split(/\r?\n/);
    const out = [];
    let inList = false;

    const closeList = () => {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        closeList();
        continue;
      }
      const blockMatch = line.match(/^@@SCAMLENS_BLOCK_(\d+)@@$/);
      if (blockMatch) {
        closeList();
        out.push(specialBlocks[Number(blockMatch[1])] || "");
        continue;
      }
      if (/^#{1,4}\s+/.test(line)) {
        closeList();
        out.push(`<h4>${formatInlineMarkdown(line.replace(/^#{1,4}\s+/, ""))}</h4>`);
        continue;
      }
      if (/^\*\*[^*]+:?\*\*$/.test(line)) {
        closeList();
        out.push(`<h4>${formatInlineMarkdown(line.replace(/^\*\*|\*\*$/g, ""))}</h4>`);
        continue;
      }
      if (/^[-*]\s+/.test(line)) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push(`<li>${formatInlineMarkdown(line.replace(/^[-*]\s+/, ""))}</li>`);
        continue;
      }
      closeList();
      out.push(`<p>${formatInlineMarkdown(line)}</p>`);
    }
    closeList();
    return out.join("");
  }

  const _TOOL_STAGES = new Set([
    "orchestrator_tools_dispatched",
    "orchestrator_tool_done",
    "evaluator_tool_done",
  ]);

  function appendStatusEvent(ev, isError = false) {
    const feed = document.getElementById("liveStatusFeed");
    const subtitle = document.getElementById("liveStageSubtitle");
    if (!feed) return;

    feed.querySelectorAll(".feed-item.latest").forEach((el) => el.classList.remove("latest"));
    const stage = ev.stage || "status";
    const isLlm = _LLM_STAGES.has(stage) || Boolean(ev.data && ev.data.llm_call);
    const isTool = _TOOL_STAGES.has(stage);
    const li = document.createElement("li");
    li.className = `feed-item latest${isLlm ? " llm-event" : ""}${isTool ? " tool-event" : ""}${isError ? " error" : ""}`;
    li.innerHTML = `
      <div class="feed-top-row">
        <span class="feed-time">${escapeHtml(ev.timestamp || "")}</span>
        <span class="feed-stage">${escapeHtml(stage)}</span>
      </div>
      <div class="feed-body">
        <div class="feed-msg">${escapeHtml(ev.message || "")}</div>
        ${ev.detail ? `<div class="feed-detail">${escapeHtml(ev.detail)}</div>` : ""}
      </div>
    `;
    feed.appendChild(li);
    feed.scrollTop = feed.scrollHeight;
    if (subtitle && ev.message) {
      subtitle.textContent = ev.message;
    }

    // When an email is parsed during live streaming, show a clear inline snapshot!
    if (ev.stage === "email_parsed" && ev.data && ev.data.email) {
      const em = ev.data.email;
      const snapshot = document.getElementById("liveEmailSnapshot");
      if (snapshot) {
        snapshot.classList.remove("hidden");
        snapshot.innerHTML = `
          <div><strong>Email Being Analyzed:</strong> ${escapeHtml(em.subject)}</div>
          <div class="snapshot-meta-row">
            <span><strong>From:</strong> ${escapeHtml(em.sender || em.sender_email)}</span>
            <span><strong>Auth:</strong> SPF=${escapeHtml(em.spf_status)} / DKIM=${escapeHtml(em.dkim_status)} / DMARC=${escapeHtml(em.dmarc_status)}</span>
            <span><strong>URLs:</strong> ${(em.extracted_urls || []).length}</span>
            <span><strong>Attachments:</strong> ${(em.attachments || []).length}</span>
          </div>
        `;
      }
      renderParsedEmail(em);
    }
  }

  async function streamSSE(url, body, handlers) {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`HTTP ${resp.status}: ${txt}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";

      for (const frame of frames) {
        if (!frame.trim() || frame.startsWith(":")) continue;
        let eventName = "message";
        const dataLines = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (!dataLines.length) continue;
        let parsedData = {};
        try {
          parsedData = JSON.parse(dataLines.join("\n"));
        } catch {
          parsedData = { message: dataLines.join("\n") };
        }
        if (handlers[eventName]) {
          handlers[eventName](parsedData);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Result Renderer
  // ---------------------------------------------------------------------------
  function verdictClass(verdict) {
    const v = (verdict || "").toLowerCase();
    if (v.includes("likely scam")) return "verdict-scam";
    if (v.includes("suspicious")) return "verdict-suspicious";
    if (v.includes("insufficient")) return "verdict-insufficient";
    return "verdict-clear";
  }

  function renderEvidenceCards() {
    const list = document.getElementById("evidenceList");
    if (!list) return;
    const filtered = state.evidenceFilter === "ALL"
      ? state.currentFindings
      : state.currentFindings.filter((f) => f.category === state.evidenceFilter || f.severity === state.evidenceFilter);

    if (!filtered.length) {
      list.innerHTML = `<p class="empty-state">No evidence indicators matched this filter.</p>`;
      return;
    }

    list.innerHTML = filtered.map((item) => {
      const sev = item.severity || "INFO";
      const sevBadge = `badge-${sev.toLowerCase()}`;
      const verifiedBadge = item.is_verified
        ? `<span class="badge badge-verified">Verified</span>`
        : `<span class="badge badge-heuristic">Heuristic</span>`;
      const metaKeys = item.metadata && Object.keys(item.metadata).length > 0;
      return `
        <div class="evidence-card sev-${escapeHtml(sev)}">
          <div class="evidence-top">
            <span class="badge ${sevBadge}">${escapeHtml(sev)}</span>
            <span class="badge badge-info">${escapeHtml(item.category)}</span>
            ${verifiedBadge}
            <span class="badge badge-heuristic">${escapeHtml(item.source)}</span>
          </div>
          <div class="evidence-summary">${escapeHtml(item.summary)}</div>
          ${item.details ? `<p class="evidence-details">${escapeHtml(item.details)}</p>` : ""}
          ${metaKeys ? `
            <details class="evidence-meta">
              <summary>Metadata</summary>
              <pre>${escapeHtml(JSON.stringify(item.metadata, null, 2))}</pre>
            </details>
          ` : ""}
        </div>
      `;
    }).join("");
  }

  function resolveExecutionMeta(result) {
    const prov = (result && result.provenance) || [];
    const scoreEntry = [...prov].reverse().find((p) => p && ("scoring_mode" in p || "execution_mode" in p)) || {};
    const fallbackEntry = [...prov].reverse().find((p) => p && p.strategy === "orchestrator_deterministic_fallback");
    const execMode = scoreEntry.execution_mode || (fallbackEntry ? "deterministic_fallback" : "llm");
    const scoringMode = scoreEntry.scoring_mode || "deterministic_scorer";
    const aiLabel = scoreEntry.ai_provider
      ? `${scoreEntry.ai_provider}${scoreEntry.ai_model ? `/${scoreEntry.ai_model}` : ""}`
      : "LLM";
    const fallbackReason = fallbackEntry && fallbackEntry.reason ? String(fallbackEntry.reason) : "";

    if (execMode === "deterministic_fallback" || fallbackEntry) {
      return {
        isFallback: true,
        pillText: "Deterministic Fallback (No LLM)",
        pillClass: "pill pill-warn",
        shortTag: "Fallback",
        shortBadgeClass: "badge-medium",
        bannerClass: "info-banner warn",
        bannerTitle: "Deterministic Fallback Mode (No LLM Used)",
        bannerDetail: fallbackReason
          ? `AI endpoint unavailable (${fallbackReason}). Verdict and 0–100 score were computed solely by local rules, RDAP/VirusTotal, and Brand RAG.`
          : "AI endpoint unavailable or unconfigured. Verdict and 0–100 score were computed solely by local rules, RDAP/VirusTotal, and Brand RAG.",
      };
    }

    if (scoringMode === "llm_guardrailed_floored") {
      const llmScore = scoreEntry.llm_proposed_score ?? "?";
      const finalScore = scoreEntry.final_score ?? result.risk_score;
      return {
        isFallback: false,
        pillText: `Live LLM (${aiLabel}) + Security Floor`,
        pillClass: "pill pill-info",
        shortTag: "LLM+Floor",
        shortBadgeClass: "badge-info",
        bannerClass: "info-banner info",
        bannerTitle: `Live LLM (${aiLabel}) + Deterministic Security Floor`,
        bannerDetail: `LLM proposed ${llmScore}/100, raised to ${finalScore}/100 by verified high-severity evidence guardrails.`,
      };
    }

    if (scoringMode === "llm_guardrailed") {
      return {
        isFallback: false,
        pillText: `Live LLM Verdict (${aiLabel})`,
        pillClass: "pill pill-ok",
        shortTag: "Live LLM",
        shortBadgeClass: "badge-verified",
        bannerClass: "info-banner ok",
        bannerTitle: `Live LLM Verdict (${aiLabel}) — Guardrailed`,
        bannerDetail: "Verdict, risk score, and summary synthesized by the LLM from tool outputs with deterministic safety floors active.",
      };
    }

    return {
      isFallback: false,
      pillText: `Live LLM Narrative + Rule Score (${aiLabel})`,
      pillClass: "pill pill-info",
      shortTag: "LLM+Rules",
      shortBadgeClass: "badge-info",
      bannerClass: "info-banner info",
      bannerTitle: `Live LLM Narrative (${aiLabel}) + Deterministic Scorer`,
      bannerDetail: "LLM generated the investigation narrative while scorer.py computed the deterministic 0–100 risk score.",
    };
  }

  function renderInvestigationResult(result, incidentStage = "PRE_ACTION") {
    const report = document.getElementById("reportContainer");
    if (!report || !result) return;
    report.classList.remove("hidden");

    const postAlert = document.getElementById("postActionAlert");
    const hasPostFinding = (result.evidence_findings || []).some((f) => f.source === "incident_stage_tracker");
    if (incidentStage === "POST_ACTION" || hasPostFinding) {
      postAlert.classList.remove("hidden");
    } else {
      postAlert.classList.add("hidden");
    }

    const execMeta = resolveExecutionMeta(result);
    const modeBanner = document.getElementById("executionModeBanner");
    if (modeBanner) {
      modeBanner.className = execMeta.bannerClass;
      modeBanner.innerHTML = `<strong>${escapeHtml(execMeta.bannerTitle)}:</strong> ${escapeHtml(execMeta.bannerDetail)}`;
    }

    const vBadge = document.getElementById("verdictBadge");
    vBadge.textContent = result.verdict;
    vBadge.className = `verdict-badge ${verdictClass(result.verdict)}`;

    const vSourcePill = document.getElementById("verdictSourcePill");
    if (vSourcePill) {
      vSourcePill.textContent = execMeta.pillText;
      vSourcePill.className = execMeta.pillClass;
    }

    const fullSummary = (result.summary || "").trim();
    const firstBreak = fullSummary.indexOf("\n\n");
    const headline = firstBreak >= 0 ? fullSummary.slice(0, firstBreak) : fullSummary;
    const narrative = firstBreak >= 0 ? fullSummary.slice(firstBreak + 2).trim() : "";

    const headlineEl = document.getElementById("reportHeadline");
    if (headlineEl) headlineEl.textContent = headline;

    const summarySection = document.getElementById("reportSummarySection");
    const summaryEl = document.getElementById("reportSummary");
    if (narrative) {
      summaryEl.innerHTML = formatReportSummaryHtml(narrative);
      if (summarySection) summarySection.classList.remove("hidden");
    } else {
      summaryEl.innerHTML = "";
      if (summarySection) summarySection.classList.add("hidden");
    }

    const score = Number(result.risk_score || 0);
    document.getElementById("riskScoreValue").textContent = String(score);
    const bar = document.getElementById("riskScoreBar");
    bar.style.width = `${Math.max(4, Math.min(100, score))}%`;
    bar.style.background = score >= 70 ? "var(--danger)" : score >= 35 ? "var(--warn)" : "var(--ok)";

    const confPct = Math.round(Number(result.confidence || 0) * 100);
    document.getElementById("confidenceValue").textContent = String(confPct);
    document.getElementById("confidenceBar").style.width = `${confPct}%`;

    const recsEl = document.getElementById("recommendationsList");
    recsEl.innerHTML = (result.recommended_actions || [])
      .map((act) => `<li>${escapeHtml(act)}</li>`)
      .join("");

    state.currentFindings = result.evidence_findings || [];
    state.evidenceFilter = "ALL";
    document.getElementById("evidenceCount").textContent = String(state.currentFindings.length);

    const categories = Array.from(new Set(state.currentFindings.map((f) => f.category)));
    const filtersEl = document.getElementById("evidenceFilters");
    filtersEl.innerHTML = ["ALL", ...categories]
      .map((cat) => `<button type="button" class="filter-pill ${cat === "ALL" ? "active" : ""}" data-filter="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`)
      .join("");
    filtersEl.querySelectorAll(".filter-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.evidenceFilter = btn.dataset.filter;
        filtersEl.querySelectorAll(".filter-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        renderEvidenceCards();
      });
    });
    renderEvidenceCards();

    const uncList = document.getElementById("uncertaintiesList");
    const uncSection = document.getElementById("uncertaintiesSection");
    if ((result.uncertainties || []).length) {
      uncSection.classList.remove("hidden");
      uncList.innerHTML = result.uncertainties.map((u) => `<li>${escapeHtml(u)}</li>`).join("");
    } else {
      uncSection.classList.add("hidden");
    }

    const provList = document.getElementById("provenanceList");
    const provSection = document.getElementById("provenanceSection");
    const provCount = document.getElementById("provenanceCount");
    const provEntries = result.provenance || [];
    if (provCount) provCount.textContent = String(provEntries.length);
    if (provEntries.length) {
      provSection.classList.remove("hidden");
      provList.innerHTML = provEntries
        .map((p) => `<div class="prov-row">${escapeHtml(JSON.stringify(p))}</div>`)
        .join("");
    } else {
      provSection.classList.add("hidden");
    }

    document.getElementById("disclaimerText").textContent = result.disclaimer || "";
  }

  // ---------------------------------------------------------------------------
  // System Health, Registry & Samples
  // ---------------------------------------------------------------------------
  async function loadSystemStatus(forceRefresh = false) {
    try {
      const healthUrl = forceRefresh ? "/api/v1/health?refresh=1" : "/api/v1/health";
      const [health, gmail] = await Promise.all([
        fetch(healthUrl).then((r) => r.json()),
        fetch("/api/v1/emails/gmail/status").then((r) => r.json()),
      ]);

      const pillProv = document.getElementById("pillProvider");
      const reach = health.ai_reachability || {};
      const reachLabel = reach.label || (reach.reachable ? "Online" : "Unknown");
      const latSuffix = reach.reachable && typeof reach.latency_ms === "number"
        ? ` (${Math.round(reach.latency_ms)}ms)`
        : "";
      pillProv.textContent = `AI: ${health.ai_provider} (${health.ai_model}) • ${reachLabel}${latSuffix}`;
      if (reach.reachable) {
        pillProv.className = "pill pill-ok";
      } else if (reach.status === "no_key" || reach.status === "unconfigured") {
        pillProv.className = "pill pill-warn";
      } else {
        pillProv.className = "pill pill-danger";
      }
      pillProv.style.cursor = "pointer";
      pillProv.title = `${reach.detail || "AI endpoint status"} — Click to re-check (0 tokens)`;

      const pillIntel = document.getElementById("pillIntel");
      pillIntel.textContent = health.mock_intelligence ? "Intel: Simulated Mock" : "Intel: Live RDAP / VT";
      pillIntel.className = `pill ${health.mock_intelligence ? "pill-warn" : "pill-ok"}`;

      const pillPriv = document.getElementById("pillPrivacy");
      pillPriv.textContent = health.enable_pii_redaction ? "Privacy Guard: ON" : "Privacy Guard: OFF";
      pillPriv.className = `pill ${health.enable_pii_redaction ? "pill-ok" : "pill-warn"}`;

      const pillGmail = document.getElementById("pillGmail");
      state.gmailReady = Boolean(gmail.ready);
      state.gmailConnectedEmail = gmail.connected_email || null;
      pillGmail.style.cursor = "pointer";
      pillGmail.title = state.gmailConnectedEmail
        ? `Connected Gmail: ${state.gmailConnectedEmail} (click to open)`
        : "Open Live Gmail Forensics";

      const banner = document.getElementById("gmailAuthBanner");
      if (banner) {
        const acctPrefix = state.gmailConnectedEmail
          ? `Connected: ${state.gmailConnectedEmail} • `
          : "";
        const missingNote = (!gmail.credentials_exists || !gmail.token_exists)
          ? ` (credentials.json: ${gmail.credentials_exists ? "found" : "missing"}, token.json: ${gmail.token_exists ? "found" : "missing"})`
          : "";
        banner.textContent = `${acctPrefix}${gmail.status_note}${missingNote}`;
        banner.className = `info-banner ${gmail.ready ? "ok" : "warn"}`;
      }
      syncGmailAutoPollState();
    } catch (err) {
      console.error("Failed to fetch health:", err);
    }
  }

  async function loadSamplesAndRegistry() {
    try {
      const [samplesResp, regResp] = await Promise.all([
        fetch("/api/v1/samples").then((r) => r.json()),
        fetch("/api/v1/registry").then((r) => r.json()),
      ]);

      state.samples = samplesResp.samples || [];
      const select = document.getElementById("samplePresetSelect");
      state.samples.forEach((s) => {
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = `${s.id}: ${s.name}`;
        select.appendChild(opt);
      });

      const casesDiv = document.getElementById("benchmarkCasesContainer");
      casesDiv.innerHTML = state.samples.map((s) => `
        <div class="sample-case-card">
          <div>
            <strong>${escapeHtml(s.id)} — ${escapeHtml(s.name)}</strong>
            <div class="hint">${escapeHtml((s.submission.text || "").slice(0, 110))}...</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-sample-id="${escapeHtml(s.id)}">Load &amp; Run</button>
        </div>
      `).join("");
      casesDiv.querySelectorAll("[data-sample-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          applySampleCase(btn.dataset.sampleId);
          switchTab("investigator");
          runMultimodalInvestigation();
        });
      });

      const banks = regResp.banks || {};
      document.getElementById("registryBanksContainer").innerHTML = Object.entries(banks).map(([key, b]) => `
        <div class="registry-item">
          <strong>${escapeHtml(b.official_name)} (${escapeHtml(key.toUpperCase())})</strong>
          <div class="hint">Domains: ${(b.official_domains || []).map(escapeHtml).join(", ")}</div>
          <div class="hint">SMS Headers: ${(b.sms_headers || []).map(escapeHtml).join(", ")} | Helpline: ${escapeHtml(b.helpline)}</div>
        </div>
      `).join("");

      const gov = regResp.government_services || {};
      document.getElementById("registryGovContainer").innerHTML = Object.entries(gov).map(([key, g]) => `
        <div class="registry-item">
          <strong>${escapeHtml(g.name || key)}</strong>
          <div class="hint">${g.official_domains ? `Domains: ${g.official_domains.map(escapeHtml).join(", ")} | ` : ""}${g.portal ? `Portal: ${escapeHtml(g.portal)} | ` : ""}Helpline: ${escapeHtml(g.national_helpline || g.helpline || "N/A")}</div>
        </div>
      `).join("");

      document.getElementById("registryUpiRules").innerHTML = (regResp.upi_legitimacy_guidelines || [])
        .map((rule) => `<li>${escapeHtml(rule)}</li>`)
        .join("");
    } catch (err) {
      console.error("Failed loading samples/registry:", err);
    }
  }

  function applySampleCase(sampleId) {
    const sample = state.samples.find((s) => s.id === sampleId);
    if (!sample) return;
    const sub = sample.submission || {};
    document.getElementById("inputText").value = sub.text || "";
    document.getElementById("charCount").textContent = String((sub.text || "").length);
    document.getElementById("inputUrls").value = (sub.urls || []).join("\n");
    document.getElementById("inputQr").value = (sub.qr_payloads || [])[0] || "";
    updateQrLivePreview();
    document.getElementById("inputContext").value = sub.context_description || "";
    const stageVal = sub.incident_stage || "PRE_ACTION";
    const radio = document.querySelector(`input[name="incidentStage"][value="${stageVal}"]`);
    if (radio) radio.checked = true;
  }

  // ---------------------------------------------------------------------------
  // Tab 1: Multimodal Investigator
  // ---------------------------------------------------------------------------
  function updateQrLivePreview() {
    const val = document.getElementById("inputQr").value.trim();
    const box = document.getElementById("qrLivePreview");
    if (!val) {
      box.classList.add("hidden");
      return;
    }
    if (val.toLowerCase().startsWith("upi://pay")) {
      try {
        const qs = new URLSearchParams(val.split("?")[1] || "");
        box.innerHTML = `<strong>UPI Preview:</strong> Payee VPA=<code>${escapeHtml(qs.get("pa") || "unknown")}</code> | Name=${escapeHtml(qs.get("pn") || "unknown")}${qs.get("am") ? ` | Amount=INR ${escapeHtml(qs.get("am"))}` : ""}`;
        box.classList.remove("hidden");
        return;
      } catch {}
    }
    box.innerHTML = `<strong>QR Payload:</strong> ${escapeHtml(val.slice(0, 120))}`;
    box.classList.remove("hidden");
  }

  const _SCAN_ACTION_BTN_IDS = [
    "runInvestigateBtn",
    "investigateSelectedEmailBtn",
    "investigateRawEmlBtn",
    "scanLocalInboxBtn",
    "scanGmailInboxBtn",
    "fetchGmailBtn",
    "loadLocalEmailsBtn",
  ];

  function setScanningBusy(busy) {
    state.isScanning = Boolean(busy);
    _SCAN_ACTION_BTN_IDS.forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = state.isScanning;
    });
  }

  function handleImageFiles(files) {
    const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    Array.from(files).forEach((file) => {
      if (!file.type.startsWith("image/")) return;
      if (file.size > MAX_IMAGE_BYTES) {
        mountResultsTemplate("multimodalResultsSlot");
        appendStatusEvent(
          {
            stage: "error",
            message: `Image '${file.name}' exceeds the 10 MB upload limit.`,
            timestamp: formatIstTime(),
          },
          true
        );
        return;
      }
      const reader = new FileReader();
      reader.onload = (e) => {
        const resultUrl = String(e.target.result || "");
        if (!/^data:image\//i.test(resultUrl)) return;
        state.uploadedImages.push({
          filename: file.name,
          data_base64: resultUrl,
          previewUrl: resultUrl,
        });
        renderImagePreviews();
      };
      reader.readAsDataURL(file);
    });
  }

  function renderImagePreviews() {
    const list = document.getElementById("imagePreviewList");
    list.innerHTML = state.uploadedImages.map((img, idx) => `
      <div class="img-thumb">
        <img src="${escapeHtml(img.previewUrl)}" alt="${escapeHtml(img.filename)}" />
        <button type="button" data-remove-img="${idx}" title="Remove">&times;</button>
        <span>${escapeHtml(img.filename)}</span>
      </div>
    `).join("");
    list.querySelectorAll("[data-remove-img]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.uploadedImages.splice(Number(btn.dataset.removeImg), 1);
        renderImagePreviews();
      });
    });
  }

  async function runMultimodalInvestigation() {
    if (state.isScanning) return;
    mountResultsTemplate("multimodalResultsSlot");
    setScanningBusy(true);

    const text = document.getElementById("inputText").value;
    const urlsRaw = document.getElementById("inputUrls").value;
    const urls = urlsRaw.split(/[\n,]+/).map((u) => u.trim()).filter(Boolean);
    const qr = document.getElementById("inputQr").value.trim();
    const context = document.getElementById("inputContext").value.trim();
    const stageEl = document.querySelector('input[name="incidentStage"]:checked');
    const incidentStage = stageEl ? stageEl.value : "PRE_ACTION";

    resetLiveFeed("Streaming live multimodal checks...");
    startLiveTimer();

    try {
      await streamSSE("/api/v1/investigate/stream", {
        text: text || null,
        urls,
        qr_payloads: qr ? [qr] : [],
        uploaded_images: state.uploadedImages.map((i) => ({ filename: i.filename, data_base64: i.data_base64 })),
        context_description: context || null,
        incident_stage: incidentStage,
        strategy: getStrategy(),
      }, {
        status: (ev) => appendStatusEvent(ev),
        result: (data) => {
          stopLiveTimer("done");
          renderInvestigationResult(data.investigation, incidentStage);
        },
        error: (err) => {
          stopLiveTimer("error");
          appendStatusEvent({ stage: "error", message: err.message, timestamp: err.timestamp }, true);
        },
      });
    } catch (err) {
      stopLiveTimer("error");
      appendStatusEvent({ stage: "error", message: err.message }, true);
    } finally {
      setScanningBusy(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Tab 2: Email & Gmail Forensics
  // ---------------------------------------------------------------------------
  function authPill(label, val) {
    const v = (val || "unknown").toLowerCase();
    const cls = v === "pass" ? "badge-verified" : v.includes("fail") ? "badge-critical" : "badge-info";
    return `<span class="badge ${cls}">${escapeHtml(label)}: ${escapeHtml(v)}</span>`;
  }

  function renderEmailList(emails, sourceLabel, sourceKind = "local") {
    const normalized = (emails || []).map((em) => ({ ...em, _source: em._source || sourceKind }));
    if (sourceKind === "local" || sourceKind === "gmail") {
      state.emailsBySource[sourceKind] = normalized;
      if (sourceLabel) {
        state.emailListLabels[sourceKind] = sourceLabel;
      }
    }
    state.emails = normalized;
    const listEl = document.getElementById("emailList");
    document.getElementById("emailListTitle").textContent = sourceLabel || "Inbox Messages";

    if (!state.emails.length) {
      const hasLoaded = Boolean(state.loadedSources[sourceKind]);
      document.getElementById("emailListCount").textContent = hasLoaded ? "0 message(s)" : "Not loaded";
      if (hasLoaded) {
        listEl.innerHTML = `<p class="empty-state">No emails found matching this query.</p>`;
      } else if (sourceKind === "gmail") {
        listEl.innerHTML = `<p class="empty-state">Click &ldquo;Fetch &amp; Scan Inbox&rdquo; or &ldquo;Live Scan Inbox&rdquo; to load and score your Gmail messages.</p>`;
      } else {
        listEl.innerHTML = `<p class="empty-state">Click &ldquo;Load Local Emails&rdquo; or &ldquo;Batch Scan Top 5 (Live)&rdquo; to load the offline dataset.</p>`;
      }
      return;
    }

    document.getElementById("emailListCount").textContent = `${state.emails.length} message(s)`;

    listEl.innerHTML = state.emails.map((em) => {
      const selected = state.selectedEmail && state.selectedEmail.id === em.id ? " selected" : "";
      const modeBadge = em._investigation
        ? (() => {
            const m = resolveExecutionMeta(em._investigation);
            return `<span class="badge ${m.shortBadgeClass}">${escapeHtml(m.shortTag)}</span>`;
          })()
        : "";
      const verdictTag = em._verdict
        ? `${modeBadge}<span class="badge ${em._risk_score >= 70 ? "badge-critical" : em._risk_score >= 35 ? "badge-medium" : "badge-verified"}">${escapeHtml(em._risk_score)}/100</span>`
        : em._scanStatus === "processing"
          ? `<span class="badge badge-processing">Verdict processing...</span>`
          : em._scanStatus === "queued"
            ? `<span class="badge badge-info">Verdict queued</span>`
            : `<span class="badge badge-info">${(em.extracted_urls || []).length} URL</span>`;
      return `
        <div class="email-row${selected}" data-email-id="${escapeHtml(em.id)}">
          <div class="email-row-main">
            <div class="email-row-subject">${escapeHtml(em.subject || "(No Subject)")}</div>
            <div class="email-row-meta">${escapeHtml(em.sender || em.sender_email || "Unknown sender")}</div>
            <div class="email-row-time">${escapeHtml(formatIstDateTime(em.date || em.time_of_email))}</div>
          </div>
          <div class="email-row-badges">${verdictTag}</div>
        </div>
      `;
    }).join("");

    listEl.querySelectorAll(".email-row").forEach((row) => {
      row.addEventListener("click", () => {
        const found = state.emails.find((e) => e.id === row.dataset.emailId);
        if (found) {
          renderParsedEmail(found);
          listEl.querySelectorAll(".email-row").forEach((r) => r.classList.remove("selected"));
          row.classList.add("selected");
          if (found._investigation) {
            mountResultsTemplate("emailResultsSlot");
            renderInvestigationResult(found._investigation);
          } else {
            const report = document.getElementById("reportContainer");
            if (report) report.classList.add("hidden");
          }
        }
      });
    });
  }

  function renderParsedEmail(em, sourceHint = null) {
    const existingMatch = state.emails.find((x) => x.id === em.id);
    const prevSelected = state.selectedEmail && state.selectedEmail.id === em.id ? state.selectedEmail : null;
    const resolvedSource =
      em._source ||
      (sourceHint && sourceHint !== "parsed" ? sourceHint : null) ||
      (prevSelected ? prevSelected._source : null) ||
      (existingMatch ? existingMatch._source : null) ||
      (state.activeEmailSource === "gmail" || state.activeEmailSource === "raw" ? state.activeEmailSource : "local");
    em._source = resolvedSource;
    state.selectedEmail = em;
    const box = document.getElementById("parsedEmailInspector");
    box.classList.remove("hidden");

    document.getElementById("parsedSubject").textContent = em.subject || "(No Subject)";
    document.getElementById("parsedHeadersGrid").innerHTML = `
      <div><strong>ID:</strong> <code>${escapeHtml(em.id)}</code></div>
      <div><strong>From:</strong> ${escapeHtml(em.sender || em.sender_email)}</div>
      <div><strong>Reply-To:</strong> ${escapeHtml(em.reply_to || "None")}</div>
      <div><strong>Date:</strong> ${escapeHtml(formatIstDateTime(em.date || em.time_of_email))}</div>
    `;
    document.getElementById("parsedAuthBadges").innerHTML =
      authPill("SPF", em.spf_status) +
      authPill("DKIM", em.dkim_status) +
      authPill("DMARC", em.dmarc_status);

    const attBox = document.getElementById("parsedAttachmentsBox");
    if ((em.attachments || []).length) {
      attBox.classList.remove("hidden");
      attBox.innerHTML = `<strong>Attachments:</strong> ${em.attachments.map((a) => `<code>${escapeHtml(a.filename)}</code> (${a.size_bytes} B)`).join(", ")}`;
    } else {
      attBox.classList.add("hidden");
    }

    const urlBox = document.getElementById("parsedUrlsBox");
    if ((em.extracted_urls || []).length) {
      urlBox.classList.remove("hidden");
      urlBox.innerHTML = `<strong>Extracted URLs (${em.extracted_urls.length}):</strong><ul class="parsed-url-list">${em.extracted_urls.map((u) => `<li><code>${escapeHtml(u)}</code></li>`).join("")}</ul>`;
    } else {
      urlBox.classList.add("hidden");
    }

    document.getElementById("parsedBodyPreview").textContent = em.email_content || "(Empty body)";
  }

  async function loadLocalEmailsList() {
    if (state.isScanning) return;
    mountResultsTemplate("emailResultsSlot");
    resetLiveFeed("Loading local email dataset...");
    setScanningBusy(true);
    try {
      const data = await fetch("/api/v1/emails/local").then((r) => r.json());
      if (data.detail) throw new Error(data.detail);
      document.getElementById("localDatasetInfo").textContent = `${data.source} (${data.count} emails)`;
      state.loadedSources.local = true;
      renderEmailList(data.emails || [], `Local Dataset (${data.source})`, "local");
      appendStatusEvent({ stage: "inbox_loaded", message: `Loaded ${data.count} emails from ${data.source}`, timestamp: formatIstTime() });
      if (state.emails.length) {
        renderParsedEmail(state.emails[0]);
      }
    } catch (err) {
      appendStatusEvent({ stage: "error", message: err.message }, true);
    } finally {
      setScanningBusy(false);
    }
  }

  function getGmailQuery() {
    const el = document.getElementById("gmailQueryInput");
    return el ? el.value.trim() : "-in:trash -in:drafts";
  }

  async function fetchGmailEmailsList() {
    if (state.isScanning) return;
    state.forceRescanOnFetch = false;
    return scanInboxLive("gmail");
  }

  async function investigateEmailLive(payload) {
    if (state.isScanning) return;
    mountResultsTemplate("emailResultsSlot");
    resetLiveFeed("Starting live email forensic investigation...");
    startLiveTimer();
    setScanningBusy(true);

    try {
      await streamSSE("/api/v1/investigate/email/stream", payload, {
        status: (ev) => {
          if (ev.stage === "inbox_listed" && ev.data && ev.data.connected_email) {
            state.gmailConnectedEmail = ev.data.connected_email;
            const banner = document.getElementById("gmailAuthBanner");
            if (banner) {
              banner.textContent = `Connected Email: ${state.gmailConnectedEmail} • Gmail OAuth active`;
              banner.className = "info-banner ok";
            }
            updateGmailPollIndicators();
          }
          if (ev.stage === "email_parsed" && ev.data && ev.data.email && !ev.data.email._source) {
            ev.data.email._source = payload.source === "parsed"
              ? (state.selectedEmail?._source || state.activeEmailSource)
              : payload.source;
          }
          appendStatusEvent(ev);
        },
        result: (data) => {
          stopLiveTimer("done");
          if (data.email) renderParsedEmail(data.email, payload.source);
          if (data.investigation) {
            renderInvestigationResult(data.investigation, payload.incident_stage);
            if (state.selectedEmail) {
              state.selectedEmail._verdict = data.investigation.verdict;
              state.selectedEmail._risk_score = data.investigation.risk_score;
              state.selectedEmail._investigation = data.investigation;
              const listMatch = state.emails.find((x) => x.id === state.selectedEmail.id);
              if (listMatch) {
                listMatch._verdict = data.investigation.verdict;
                listMatch._risk_score = data.investigation.risk_score;
                listMatch._investigation = data.investigation;
                listMatch._source = state.selectedEmail._source;
              }
              if (state.selectedEmail._source === "gmail" && state.selectedEmail.id) {
                state.polledGmailIds.add(state.selectedEmail.id);
              }
              renderEmailList(state.emails, document.getElementById("emailListTitle").textContent, state.selectedEmail._source);
            }
          }
        },
        error: (err) => {
          stopLiveTimer("error");
          appendStatusEvent({ stage: "error", message: err.message, timestamp: err.timestamp }, true);
        },
      });
    } catch (err) {
      stopLiveTimer("error");
      appendStatusEvent({ stage: "error", message: err.message }, true);
    } finally {
      setScanningBusy(false);
    }
  }

  async function scanInboxLive(source) {
    if (state.isScanning) return;
    mountResultsTemplate("emailResultsSlot");
    resetLiveFeed(`Starting live ${source} inbox scan...`);
    startLiveTimer();
    setScanningBusy(true);

    const query = getGmailQuery();
    const maxResults = source === "gmail" ? Number(document.getElementById("gmailMaxInput").value || 5) : 5;
    let scannedEmails = [];
    let completedCount = 0;

    try {
      await streamSSE("/api/v1/emails/scan/stream", {
        source,
        query,
        max_results: maxResults,
        include_spam_trash: true,
        strategy: getStrategy(),
        incident_stage: document.getElementById("emailPostActionCheck").checked ? "POST_ACTION" : "PRE_ACTION",
      }, {
        emails_loaded: (data) => {
          const loaded = (data.emails || []).map((em, idx) => ({
            ...em,
            _source: source,
            _scanStatus: idx === 0 ? "processing" : "queued",
          }));
          scannedEmails = loaded;
          if (source === "local" || source === "gmail") {
            state.loadedSources[source] = true;
          }
          const title = source === "gmail"
            ? `Gmail ("${query || "All Mail"}") — ${loaded.length} loaded`
            : `Local Live Scan (${loaded.length})`;
          renderEmailList(scannedEmails, title, source);
          if (scannedEmails.length) {
            renderParsedEmail(scannedEmails[0], source);
            document.getElementById("reportContainer")?.classList.add("hidden");
          }
        },
        status: (ev) => {
          if (ev.stage === "inbox_listed" && ev.data && ev.data.connected_email) {
            state.gmailConnectedEmail = ev.data.connected_email;
            const banner = document.getElementById("gmailAuthBanner");
            if (banner) {
              banner.textContent = `Connected Email: ${state.gmailConnectedEmail} • Gmail OAuth active`;
              banner.className = "info-banner ok";
            }
            updateGmailPollIndicators();
          }
          if (ev.stage === "email_scanning" && ev.data && ev.data.email_id) {
            const target = scannedEmails.find((x) => x.id === ev.data.email_id);
            if (target && !target._verdict) {
              target._scanStatus = "processing";
              renderEmailList(scannedEmails, document.getElementById("emailListTitle").textContent, source);
            }
          }
          if (ev.stage === "email_parsed" && ev.data && ev.data.email && !ev.data.email._source) {
            ev.data.email._source = source;
          }
          appendStatusEvent(ev);
        },
        email_result: (data) => {
          const incoming = data.email;
          const existing = scannedEmails.find((x) => x.id === incoming.id);
          const em = existing || incoming;
          Object.assign(em, incoming, {
            _verdict: data.investigation.verdict,
            _risk_score: data.investigation.risk_score,
            _investigation: data.investigation,
            _source: source,
            _scanStatus: "done",
          });
          if (!existing) {
            scannedEmails.push(em);
          }
          completedCount += 1;
          if (source === "gmail" && em.id) {
            state.polledGmailIds.add(em.id);
          }
          if (source === "local" || source === "gmail") {
            state.loadedSources[source] = true;
          }
          const title = `${source === "gmail" ? "Gmail" : "Local"} Live Scan (${completedCount}/${scannedEmails.length})`;
          renderEmailList(scannedEmails, title, source);
          if (!state.selectedEmail || state.selectedEmail.id === em.id || completedCount === 1) {
            renderParsedEmail(em, source);
            renderInvestigationResult(data.investigation);
          }
        },
        scan_complete: (ev) => {
          stopLiveTimer("done");
          appendStatusEvent({ stage: "scan_complete", message: ev.message, timestamp: ev.timestamp });
          if (source === "local" || source === "gmail") {
            state.loadedSources[source] = true;
          }
          if (scannedEmails.length === 0) {
            renderEmailList([], `${source === "gmail" ? "Gmail" : "Local"} Live Scan (0)`, source);
            document.getElementById("parsedEmailInspector")?.classList.add("hidden");
            document.getElementById("reportContainer")?.classList.add("hidden");
          }
          if (source === "gmail") {
            state.gmailPollNextInSec = GMAIL_POLL_INTERVAL_SEC;
            state.gmailLastPollNote = `Last scan ${ev.timestamp || formatIstTime()} • ${completedCount} scanned`;
            updateGmailPollIndicators();
          }
        },
        error: (err) => {
          stopLiveTimer("error");
          appendStatusEvent({ stage: "error", message: err.message, timestamp: err.timestamp }, true);
        },
      });
    } catch (err) {
      stopLiveTimer("error");
      appendStatusEvent({ stage: "error", message: err.message }, true);
    } finally {
      setScanningBusy(false);
    }
  }

  async function clearEmailAndSystemCache() {
    const btn = document.getElementById("clearCacheBtn");
    if (btn) btn.disabled = true;
    try {
      state.polledGmailIds.clear();
      state.emails = [];
      state.emailsBySource = { local: [], gmail: [] };
      state.loadedSources = { local: false, gmail: false };
      state.selectedEmail = null;
      state.gmailNewAlertCount = 0;
      state.gmailLastPollNote = "Cache cleared — click Fetch & Scan Inbox to re-run";
      state.forceRescanOnFetch = true;
      state.gmailPollNextInSec = GMAIL_POLL_INTERVAL_SEC;

      const listEl = document.getElementById("emailList");
      if (listEl) {
        listEl.innerHTML = `<p class="empty-state">Cache cleared. Click "Fetch &amp; Scan Inbox" or "Live Scan Inbox" to re-fetch and run investigation.</p>`;
      }
      const countEl = document.getElementById("emailListCount");
      if (countEl) countEl.textContent = "0 loaded";
      const parsedBox = document.getElementById("parsedEmailInspector");
      if (parsedBox) parsedBox.classList.add("hidden");

      mountResultsTemplate("emailResultsSlot");
      resetLiveFeed("Cache cleared. Ready to re-fetch & run orchestrator...");

      const resp = await fetch("/api/v1/cache/clear", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (resp.ok) {
        await Promise.all([loadSystemStatus(true), loadArchitectureDetails()]);
      }
      appendStatusEvent({
        stage: "cache_cleared",
        message: "Cleared cached emails, scanned IDs, and reloaded backend settings. Click Fetch Inbox to run again.",
        timestamp: formatIstTime(),
      });
      updateGmailPollIndicators();
    } catch (err) {
      appendStatusEvent({ stage: "error", message: `Failed to clear cache: ${err.message}` }, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function isGmailAutoPollEnabled() {
    const cb = document.getElementById("gmailAutoPollCheck");
    return Boolean(cb && cb.checked);
  }

  function updateGmailPollIndicators() {
    const pillGmail = document.getElementById("pillGmail");
    const pollStatus = document.getElementById("gmailPollStatus");
    const enabled = isGmailAutoPollEnabled();

    const acctTag = state.gmailConnectedEmail ? state.gmailConnectedEmail : "Gmail";

    if (!state.gmailReady) {
      if (pillGmail) {
        pillGmail.textContent = "Gmail: OAuth Needed";
        pillGmail.className = "pill pill-warn";
      }
      if (pollStatus) {
        pollStatus.textContent = "Paused (Gmail OAuth needed)";
      }
      return;
    }

    if (!enabled) {
      if (pillGmail) {
        pillGmail.textContent = state.gmailConnectedEmail
          ? `${acctTag} (Poll Off)`
          : "Gmail: Ready (Poll Off)";
        pillGmail.className = "pill pill-ok";
      }
      if (pollStatus) {
        pollStatus.textContent = state.gmailLastPollNote
          ? `Off • ${state.gmailLastPollNote}`
          : "Auto-poll paused";
      }
      return;
    }

    if (state.isScanning) {
      if (pillGmail) {
        pillGmail.textContent = `${acctTag} • Checking...`;
        pillGmail.className = "pill pill-info";
      }
      if (pollStatus) {
        pollStatus.textContent = "Polling Gmail for new emails...";
      }
      return;
    }

    if (pillGmail) {
      if (state.gmailNewAlertCount > 0) {
        pillGmail.textContent = `${acctTag} • ${state.gmailNewAlertCount} new (${state.gmailPollNextInSec}s)`;
        pillGmail.className = "pill pill-warn";
      } else {
        pillGmail.textContent = `${acctTag} • Auto-Poll (${state.gmailPollNextInSec}s)`;
        pillGmail.className = "pill pill-ok";
      }
    }
    if (pollStatus) {
      const prefix = state.gmailLastPollNote ? `${state.gmailLastPollNote} • ` : "";
      pollStatus.textContent = `${prefix}Next check in ${state.gmailPollNextInSec}s`;
    }
  }

  function syncGmailAutoPollState() {
    if (state.gmailPollTickId) {
      clearInterval(state.gmailPollTickId);
      state.gmailPollTickId = null;
    }

    if (state.gmailReady && isGmailAutoPollEnabled()) {
      state.gmailPollNextInSec = GMAIL_POLL_INTERVAL_SEC;
      state.gmailPollTickId = setInterval(() => {
        if (!state.gmailReady || !isGmailAutoPollEnabled()) return;
        if (state.isScanning) {
          updateGmailPollIndicators();
          return;
        }
        state.gmailPollNextInSec -= 1;
        if (state.gmailPollNextInSec <= 0) {
          state.gmailPollNextInSec = GMAIL_POLL_INTERVAL_SEC;
          pollGmailForNewEmails();
        } else {
          updateGmailPollIndicators();
        }
      }, 1000);
    }

    updateGmailPollIndicators();
  }

  async function pollGmailForNewEmails() {
    if (!state.gmailReady || state.isScanning || !isGmailAutoPollEnabled()) return;
    state.isScanning = true;
    updateGmailPollIndicators();

    const query = getGmailQuery();
    const maxResults = Number(document.getElementById("gmailMaxInput")?.value || 5);
    const onEmailTab = state.activeTab === "email";
    const newlyScanned = [];
    let fedStarted = false;

    try {
      await streamSSE("/api/v1/emails/scan/stream", {
        source: "gmail",
        query,
        max_results: maxResults,
        include_spam_trash: true,
        known_ids: Array.from(state.polledGmailIds),
        strategy: getStrategy(),
        incident_stage: document.getElementById("emailPostActionCheck")?.checked ? "POST_ACTION" : "PRE_ACTION",
      }, {
        status: (ev) => {
          if (ev.stage === "inbox_listed" && ev.data && ev.data.connected_email && ev.data.connected_email !== state.gmailConnectedEmail) {
            state.gmailConnectedEmail = ev.data.connected_email;
            const banner = document.getElementById("gmailAuthBanner");
            if (banner) {
              banner.textContent = `Connected Email: ${state.gmailConnectedEmail} • Gmail OAuth active`;
              banner.className = "info-banner ok";
            }
            updateGmailPollIndicators();
          }
          // Only stream into the live feed when on the Email tab + Gmail sub-tab
          if (onEmailTab && state.activeEmailSource === "gmail" && ev.stage !== "reading_inbox" && ev.stage !== "inbox_listed") {
            if (!fedStarted) {
              mountResultsTemplate("emailResultsSlot");
              resetLiveFeed("New Gmail message(s) detected — scanning...");
              startLiveTimer();
              fedStarted = true;
            }
            if (ev.stage === "email_parsed" && ev.data && ev.data.email && !ev.data.email._source) {
              ev.data.email._source = "gmail";
            }
            appendStatusEvent(ev);
          }
        },
        email_result: (data) => {
          const em = data.email;
          em._verdict = data.investigation.verdict;
          em._risk_score = data.investigation.risk_score;
          em._investigation = data.investigation;
          em._source = "gmail";
          if (em.id) state.polledGmailIds.add(em.id);
          newlyScanned.push(em);

          // Update the isolated Gmail list without mixing with Local Dataset
          const gmailList = state.emailsBySource.gmail || [];
          const existingIdx = gmailList.findIndex((x) => x.id === em.id);
          if (existingIdx >= 0) {
            gmailList[existingIdx] = em;
          } else {
            gmailList.unshift(em);
          }
          state.loadedSources.gmail = true;
          state.emailsBySource.gmail = gmailList;
          state.emailListLabels.gmail = `Gmail ("${query || "All Mail"}")`;

          if (state.activeEmailSource === "gmail") {
            renderEmailList(gmailList, state.emailListLabels.gmail, "gmail");
          }

          if (onEmailTab && state.activeEmailSource === "gmail") {
            if (!fedStarted) {
              mountResultsTemplate("emailResultsSlot");
              fedStarted = true;
            }
            renderParsedEmail(em, "gmail");
            renderInvestigationResult(data.investigation);
          }
        },
        scan_complete: (ev) => {
          if (fedStarted) {
            stopLiveTimer("done");
            appendStatusEvent({ stage: "scan_complete", message: ev.message, timestamp: ev.timestamp });
          }
          const ts = ev.timestamp || formatIstTime();
          if (newlyScanned.length > 0) {
            state.gmailNewAlertCount += newlyScanned.length;
            state.gmailLastPollNote = `Last check ${ts} • ${newlyScanned.length} new scanned`;
          } else {
            state.gmailLastPollNote = `Last check ${ts} • 0 new`;
          }
        },
        error: (err) => {
          if (fedStarted) {
            stopLiveTimer("error");
            appendStatusEvent({ stage: "error", message: err.message, timestamp: err.timestamp }, true);
          }
          state.gmailLastPollNote = `Poll error: ${err.message}`;
        },
      });
    } catch (err) {
      if (fedStarted) {
        stopLiveTimer("error");
        appendStatusEvent({ stage: "error", message: err.message }, true);
      }
      state.gmailLastPollNote = `Poll error: ${err.message}`;
    } finally {
      state.isScanning = false;
      state.gmailPollNextInSec = GMAIL_POLL_INTERVAL_SEC;
      updateGmailPollIndicators();
    }
  }

  // ---------------------------------------------------------------------------
  // Tab 4: Technical Architecture, Orchestrator & 9-Tool Explorer
  // ---------------------------------------------------------------------------
  async function loadArchitectureDetails() {
    try {
      const data = await fetch("/api/v1/architecture").then((r) => r.json());
      state.architecture = data;
      if (!state.selectedToolName && data.tools && data.tools.length) {
        state.selectedToolName = data.tools[0].name;
      }
      renderArchitectureOverview();
      renderSelectedComponent();
      renderToolSelector();
      renderSelectedTool();
    } catch (err) {
      console.error("Failed to load architecture metadata:", err);
    }
  }

  function renderArchitectureOverview() {
    const arch = state.architecture;
    if (!arch) return;
    const rt = arch.runtime || {};
    const orch = arch.orchestrator || {};

    const badgesEl = document.getElementById("techRuntimeBadges");
    if (badgesEl) {
      const reach = rt.ai_reachability || {};
      const reachCls = reach.reachable
        ? "pill-ok"
        : (reach.status === "no_key" || reach.status === "unconfigured" ? "pill-warn" : "pill-danger");
      badgesEl.innerHTML = `
        <span class="pill pill-info">Engine: ${escapeHtml(orch.architecture || "langgraph_send_fanout")}</span>
        <span class="pill pill-info">Max Turns: ${escapeHtml(orch.max_turns)}</span>
        <span class="pill pill-ok">Tools: ${(arch.tools || []).length}</span>
        <span class="pill ${reachCls}">AI: ${escapeHtml(reach.label || "Unknown")}</span>
        <span class="pill ${rt.mock_intelligence ? "pill-warn" : "pill-ok"}">${rt.mock_intelligence ? "Mock Intel" : "Live RDAP/VT"}</span>
      `;
    }

    const flowEl = document.getElementById("archComponentFlow");
    if (!flowEl) return;
    const ordered = [...(arch.components || [])].sort((a, b) => String(a.step).localeCompare(String(b.step)));
    flowEl.innerHTML = ordered.map((comp) => `
      <button type="button" class="arch-node ${comp.id === state.selectedComponentId ? "selected" : ""}" data-comp-id="${escapeHtml(comp.id)}">
        <div class="arch-node-top">
          <span class="arch-step">STEP ${escapeHtml(comp.step)}</span>
          <span class="badge badge-info">${escapeHtml(comp.badge)}</span>
        </div>
        <div class="arch-node-title">${escapeHtml(comp.title)}</div>
        <div class="arch-node-sub">${escapeHtml(comp.subtitle)}</div>
      </button>
    `).join("");

    flowEl.querySelectorAll("[data-comp-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedComponentId = btn.dataset.compId;
        renderArchitectureOverview();
        renderSelectedComponent();
      });
    });

    document.querySelectorAll("[data-diag-comp]").forEach((node) => {
      node.classList.toggle("selected-diag", node.dataset.diagComp === state.selectedComponentId);
      node.onclick = () => {
        state.selectedComponentId = node.dataset.diagComp;
        renderArchitectureOverview();
        renderSelectedComponent();
      };
    });

    document.querySelectorAll("[data-diag-tool]").forEach((chip) => {
      chip.onclick = (e) => {
        e.stopPropagation();
        state.selectedComponentId = "tools";
        state.selectedToolName = chip.dataset.diagTool;
        renderArchitectureOverview();
        renderSelectedComponent();
        renderToolSelector();
        renderSelectedTool();
      };
    });
  }

  function renderSelectedComponent() {
    const arch = state.architecture;
    const container = document.getElementById("archComponentDetail");
    if (!arch || !container) return;

    const comp = (arch.components || []).find((c) => c.id === state.selectedComponentId) || (arch.components || [])[0];
    if (!comp) return;

    const orch = arch.orchestrator || {};
    let extraHtml = "";

    if (comp.id === "orchestrator") {
      extraHtml = `
        <div class="tech-subpanel">
          <h4>LangGraph Execution Cycle (StateGraph + Dynamic Send() Fan-Out)</h4>
          <div class="orch-turn-grid">
            <div class="orch-turn-step">
              <strong>1. Ingest &amp; Planner</strong>
              <code>ingest_prechecks</code> sanitizes PII; <code>planner</code> selects tools from <code>SCAMLENS_TOOLS</code> (or builds per-vector fallback tasks).
            </div>
            <div class="orch-turn-step">
              <strong>2. Send() Fan-Out &amp; Fan-In</strong>
              LangGraph spawns parallel <code>tool_worker</code> branches via <code>Send()</code> and merges results via <code>operator.add</code> reducers.
            </div>
            <div class="orch-turn-step">
              <strong>3. Evaluator, Synthesis &amp; Guardrails</strong>
              <code>evaluator</code> verifies brand RAG via <code>Send()</code> and forwards results to Turn 2 JSON synthesis; <code>scorer.py</code> applies security floors &amp; offline fallback.
            </div>
          </div>
          <details>
            <summary style="cursor:pointer;font-weight:600;color:#bae6fd;">Inspect Live Orchestrator System Prompt (<code>tool_prompts.json</code>)</summary>
            <pre class="tech-pre">${escapeHtml(orch.system_prompt || "")}</pre>
          </details>
          <details style="margin-top:8px;">
            <summary style="cursor:pointer;font-weight:600;color:#bae6fd;">LangGraph StateGraph &amp; Fallback Config</summary>
            <pre class="tech-pre">${escapeHtml(JSON.stringify(comp.details || {}, null, 2))}</pre>
          </details>
        </div>
      `;
    } else if (comp.id === "tools") {
      extraHtml = `
        <div class="tech-subpanel">
          <h4>Tool Dispatcher Contract</h4>
          <p class="hint" style="margin-bottom:8px;">Click any of the 9 tools on the right panel to inspect its full JSON schema, checks, and few-shot calibration. Quick jump:</p>
          <div class="tool-selector-grid">
            ${(arch.tools || []).map((t) => `<button type="button" class="tool-pill-btn ${t.name === state.selectedToolName ? "active" : ""}" data-jump-tool="${escapeHtml(t.name)}">${escapeHtml(t.name)}</button>`).join("")}
          </div>
        </div>
      `;
    } else if (comp.details && Object.keys(comp.details).length) {
      extraHtml = `
        <div class="tech-subpanel">
          <h4>Technical Configuration &amp; Contracts</h4>
          <pre class="tech-pre">${escapeHtml(JSON.stringify(comp.details, null, 2))}</pre>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="card-header" style="margin-bottom:6px;">
        <div>
          <span class="badge badge-info">STEP ${escapeHtml(comp.step)} &bull; ${escapeHtml(comp.badge)}</span>
          <h2 style="margin-top:6px;">${escapeHtml(comp.title)}</h2>
          <p class="hint">${escapeHtml(comp.subtitle)}</p>
        </div>
      </div>
      <div class="tech-module-path">${escapeHtml(comp.module)}</div>
      <p style="margin:0 0 10px;font-size:0.86rem;">${escapeHtml(comp.summary)}</p>
      <strong style="font-size:0.82rem;color:#cbd5e1;">How It Works</strong>
      <ul class="tech-detail-list">
        ${(comp.highlights || []).map((h) => `<li>${escapeHtml(h)}</li>`).join("")}
      </ul>
      ${extraHtml}
    `;

    container.querySelectorAll("[data-jump-tool]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedToolName = btn.dataset.jumpTool;
        renderSelectedComponent();
        renderToolSelector();
        renderSelectedTool();
      });
    });
  }

  function renderToolSelector() {
    const arch = state.architecture;
    const el = document.getElementById("archToolPills");
    if (!arch || !el) return;

    el.innerHTML = (arch.tools || []).map((t) => `
      <button type="button" class="tool-pill-btn ${t.name === state.selectedToolName ? "active" : ""}" data-tool-name="${escapeHtml(t.name)}">
        ${escapeHtml(t.name)}
      </button>
    `).join("");

    el.querySelectorAll("[data-tool-name]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedToolName = btn.dataset.toolName;
        renderToolSelector();
        renderSelectedTool();
        if (state.selectedComponentId === "tools") {
          renderSelectedComponent();
        }
      });
    });
  }

  function renderSelectedTool() {
    const arch = state.architecture;
    const box = document.getElementById("archToolDetail");
    if (!arch || !box) return;

    const tool = (arch.tools || []).find((t) => t.name === state.selectedToolName) || (arch.tools || [])[0];
    if (!tool) return;

    const ex = (tool.few_shot_examples || [])[0];
    box.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
        <strong style="font-size:0.95rem;font-family:var(--mono);color:#7dd3fc;">${escapeHtml(tool.name)}</strong>
        <span class="badge badge-verified">${escapeHtml(tool.execution)}</span>
      </div>
      <p style="margin:0 0 8px;">${escapeHtml(tool.description)}</p>
      <div class="tech-module-path" style="margin-top:0;">${escapeHtml(tool.module)}</div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
        ${(tool.categories || []).map((c) => `<span class="badge badge-info">${escapeHtml(c)}</span>`).join("")}
      </div>

      ${(tool.checks || []).length ? `
        <strong style="font-size:0.8rem;color:#cbd5e1;">Forensic Checks &amp; Severities</strong>
        <ul class="tech-detail-list">
          ${tool.checks.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}
        </ul>
      ` : ""}

      ${(tool.guidelines || []).length ? `
        <strong style="font-size:0.8rem;color:#cbd5e1;">Agent Prompt Guidelines</strong>
        <ul class="tech-detail-list">
          ${tool.guidelines.map((g) => `<li>${escapeHtml(g)}</li>`).join("")}
        </ul>
      ` : ""}

      <details open>
        <summary style="cursor:pointer;font-weight:600;color:#bae6fd;font-size:0.8rem;">OpenAI Parameter Schema</summary>
        <pre class="tech-pre">${escapeHtml(JSON.stringify(tool.parameters || {}, null, 2))}</pre>
      </details>

      ${ex ? `
        <details style="margin-top:8px;">
          <summary style="cursor:pointer;font-weight:600;color:#bae6fd;font-size:0.8rem;">Few-Shot Calibration Example</summary>
          <pre class="tech-pre">${escapeHtml(JSON.stringify(ex, null, 2))}</pre>
        </details>
      ` : ""}
    `;
  }

  // ---------------------------------------------------------------------------
  // Navigation & Event Binding
  // ---------------------------------------------------------------------------
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tabName);
    });
    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.classList.toggle("active", panel.id === `tab-${tabName}`);
    });
    if (tabName === "investigator") {
      mountResultsTemplate("multimodalResultsSlot");
    } else if (tabName === "email") {
      mountResultsTemplate("emailResultsSlot");
    }
  }

  function init() {
    mountResultsTemplate("multimodalResultsSlot");
    loadSystemStatus();
    loadSamplesAndRegistry();
    loadArchitectureDetails();

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll(".subtab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const src = btn.dataset.emailSource;
        state.activeEmailSource = src;
        document.querySelectorAll(".subtab-btn").forEach((b) => b.classList.toggle("active", b === btn));
        document.getElementById("emailSourceLocal").classList.toggle("active", src === "local");
        document.getElementById("emailSourceGmail").classList.toggle("active", src === "gmail");
        document.getElementById("emailSourceRaw").classList.toggle("active", src === "raw");

        if (src === "local" || src === "gmail") {
          const scopedList = state.emailsBySource[src] || [];
          state.selectedEmail = scopedList.length ? scopedList[0] : null;
          renderEmailList(scopedList, state.emailListLabels[src], src);
          if (state.selectedEmail) {
            renderParsedEmail(state.selectedEmail, src);
            if (state.selectedEmail._investigation) {
              mountResultsTemplate("emailResultsSlot");
              renderInvestigationResult(state.selectedEmail._investigation);
            } else {
              document.getElementById("reportContainer")?.classList.add("hidden");
            }
          } else {
            document.getElementById("parsedEmailInspector")?.classList.add("hidden");
            document.getElementById("reportContainer")?.classList.add("hidden");
          }
        } else {
          document.getElementById("reportContainer")?.classList.add("hidden");
        }
      });
    });

    document.getElementById("inputText").addEventListener("input", (e) => {
      document.getElementById("charCount").textContent = String(e.target.value.length);
    });
    document.getElementById("inputQr").addEventListener("input", updateQrLivePreview);

    document.getElementById("samplePresetSelect").addEventListener("change", (e) => {
      if (e.target.value) applySampleCase(e.target.value);
    });

    const dropzone = document.getElementById("imageDropzone");
    const fileInput = document.getElementById("inputImages");
    document.getElementById("browseImagesBtn").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", (e) => handleImageFiles(e.target.files));
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      handleImageFiles(e.dataTransfer.files);
    });

    document.getElementById("investigateForm").addEventListener("submit", (e) => {
      e.preventDefault();
      runMultimodalInvestigation();
    });

    document.getElementById("clearInvestigateBtn").addEventListener("click", () => {
      document.getElementById("investigateForm").reset();
      document.getElementById("charCount").textContent = "0";
      state.uploadedImages = [];
      renderImagePreviews();
      updateQrLivePreview();
    });

    document.getElementById("loadLocalEmailsBtn").addEventListener("click", loadLocalEmailsList);
    document.getElementById("scanLocalInboxBtn").addEventListener("click", () => scanInboxLive("local"));
    document.getElementById("fetchGmailBtn").addEventListener("click", fetchGmailEmailsList);
    document.getElementById("scanGmailInboxBtn").addEventListener("click", () => scanInboxLive("gmail"));
    document.getElementById("clearCacheBtn").addEventListener("click", clearEmailAndSystemCache);
    document.getElementById("gmailAutoPollCheck").addEventListener("change", syncGmailAutoPollState);
    document.getElementById("pillProvider")?.addEventListener("click", async () => {
      const pillProv = document.getElementById("pillProvider");
      if (pillProv) {
        pillProv.className = "pill pill-muted";
        pillProv.textContent = "AI: checking (0 tokens)...";
      }
      await loadSystemStatus(true);
    });
    document.getElementById("pillGmail").addEventListener("click", () => {
      state.gmailNewAlertCount = 0;
      switchTab("email");
      document.querySelector('.subtab-btn[data-email-source="gmail"]')?.click();
      updateGmailPollIndicators();
    });

    document.getElementById("rawEmlFileInput").addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        document.getElementById("rawEmlInput").value = ev.target.result;
      };
      reader.readAsText(file);
    });

    document.getElementById("investigateRawEmlBtn").addEventListener("click", () => {
      const rawEml = document.getElementById("rawEmlInput").value;
      if (!rawEml.trim()) return;
      investigateEmailLive({
        source: "raw",
        raw_eml: rawEml,
        strategy: getStrategy(),
        incident_stage: document.getElementById("emailPostActionCheck").checked ? "POST_ACTION" : "PRE_ACTION",
      });
    });

    document.getElementById("investigateSelectedEmailBtn").addEventListener("click", () => {
      if (!state.selectedEmail) return;
      if (state.selectedEmail._source === "raw") {
        const rawEml = document.getElementById("rawEmlInput").value;
        investigateEmailLive({
          source: "raw",
          raw_eml: rawEml,
          strategy: getStrategy(),
          incident_stage: document.getElementById("emailPostActionCheck").checked ? "POST_ACTION" : "PRE_ACTION",
        });
        return;
      }
      // Investigate the already-fetched email payload directly (no message ID lookup)
      investigateEmailLive({
        source: "parsed",
        email: state.selectedEmail,
        strategy: getStrategy(),
        incident_stage: document.getElementById("emailPostActionCheck").checked ? "POST_ACTION" : "PRE_ACTION",
      });
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
