# Security & Client Confidentiality Policy

At **LexHarness**, we understand that attorneys, public defenders, and legal aid professionals have strict ethical duties under **ABA Model Rule 1.6 (Confidentiality of Information)**, state equivalents, and court confidentiality orders.

Our security model is built around **local-first control and transparency**.

---

## Architecture & Confidentiality Guarantees

### 1. Local-First Matter Storage
- **No Centralized Cloud Database**: LexHarness does not run a hosted multi-tenant backend that stores your clients' data.
- **Local On-Disk Database**: All case dockets, pleadings, discovery exhibits, deposition transcripts, notes, and work-product drafts remain stored directly on your computer inside a local SQLite database (`<userData>/lexharness-data/lexharness.sqlite`).
- **Offline Sample Mode**: LexHarness includes a built-in offline sample casework simulator so you can evaluate the workflow without connecting an AI account. Live legal drafting and review run through the external AI coding agents you choose to connect (OpenAI Codex, Claude Code, or Antigravity).

### 2. Built-In On-Device PII Redaction & Anti-Mosaic Shield
- Before any prompt, system instruction, exhibit excerpt, or peer-review call is sent to a connected AI provider, LexHarness runs a **pinned, built-in on-device PII detection model** (`onnx-community/bert-small-pii-detection-ONNX` INT8 via `onnxruntime-node`, SHA-256 verified and bundled inside the installer—no Ollama, Python, or external daemon required) strictly for PII redaction.
- **Fail-Closed Protection**: If the built-in PII engine or model checksum fails to load, cloud dispatch is blocked rather than silently falling back to regex-only scrubbing.
- **Anti-Mosaic Tagging & Local Re-Hydration**: Client names, opposing parties, witnesses, officers, private organizations, local folder paths, exhibit filenames, custom Bates prefixes, dockets, identifying calendar dates, street addresses, exact dollar amounts, and structured IDs (SSN, DOB, phone, email, DL, financial/record IDs) are replaced with consistent per-matter encrypted placeholders and restored locally when the draft returns. Multi-jurisdiction legal citations, precedent case names, controlling state/federal level, and `H:M:S` transcript timestamps stay intact.
- **Per-Matter Roster, Allowlist & Pre-Dispatch Review Gate**: Uploaded and synced case files auto-populate each matter's Confidential Roster with one-click **Always Redact / Keep Visible** controls. Enable **Pre-Dispatch Review Gate** in Settings to inspect the exact redacted prompt and system instructions before anything leaves your computer.

### 3. Operating System-Encrypted API Keys
- Any API credentials you choose to provide are encrypted using your computer's native operating system security:
  - **macOS**: Apple Keychain via Electron `safeStorage`
  - **Windows**: Windows Data Protection API (DPAPI) via Electron `safeStorage`
- Keys are never logged in plain text or shared with third parties.

---

## Supported Versions

| Version | Supported |
| :--- | :--- |
| **0.10.x (Latest)** | ✅ Yes |
| < 0.10.0 | ❌ Upgrade to latest release |

---

## Reporting a Security Concern or Vulnerability

If you discover a security issue or potential confidentiality risk in LexHarness:

1. **Please do not open a public issue.**
2. **Submit a Private Vulnerability Report**:
   - Go to the [**Security Advisory tab**](https://github.com/bentito/free-legal-assist/security/advisories/new) on our GitHub repository and click **Report a vulnerability**.
   - Alternatively, email the maintainer directly at the email listed on their GitHub profile.
3. **What to Include**:
   - A description of the issue and potential impact on user data or confidentiality.
   - Clear steps or sample mock files to reproduce the behavior (never use real client data).
   - Your operating system (macOS or Windows) and LexHarness version.

We take security and legal confidentiality seriously and will acknowledge reports promptly and coordinate a fix and release.
