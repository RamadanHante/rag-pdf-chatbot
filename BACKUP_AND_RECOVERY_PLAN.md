# RAG PDF Chatbot Backup and Recovery Plan

## Scope and current findings

This is an inspection and planning document only. No backup or restore was executed; no application code, environment variables, Render settings, stored data, or backup project was changed or inspected.

### Persisted data and locations

`backend/app/config.py` resolves `DATA_DIR` from the process environment. If it is unset, the default is `backend/data` relative to the backend package.

- **Current local default:** `backend\data` (relative to the repository root)
- **PDFs:** `backend\data\pdfs\<document_id>.pdf`; stored under generated document IDs, not uploaded filenames.
- **ChromaDB:** `backend\data\chroma\` (the complete directory, including `chroma.sqlite3` and all segment/index files).
- **Document registry:** `backend\data\documents.json`; maps document IDs to names, status, collection, embedding provider, page/chunk counts, and other metadata.
- **Persistent chat history:** `backend\data\chat_history.json`; contains session-to-document mappings, messages, and assistant citation sources.
- **Browser-side restoration mapping:** browser `localStorage` key `chatSessions` maps document IDs to session IDs; `activeDocId` stores the selected document. This mapping is not in `DATA_DIR`. It is needed by the current UI to automatically reconnect a browser to a persisted session.

The local data directory was present during inspection and contained 2 PDFs (480,226 bytes total), 5 Chroma files (770,212 bytes total), `documents.json` (863 bytes), and `chat_history.json` (20,816 bytes). The contents of the PDFs and JSON were not read. `backend/data/` is ignored by Git and no data files there are tracked.

**Render path:** `render.yaml` defines a Free web service, does not set `DATA_DIR`, and does not configure a persistent disk. With the default Render checkout path, the code resolves data under `/opt/render/project/src/backend/data`; confirm the actual value at runtime because a dashboard environment override is not visible in this repository. From the service's backend directory, this prints only the resolved data path (not secrets):

```sh
python -c 'from app.config import settings; print(settings.DATA_DIR)'
```

The previous `FINAL_DEPLOYMENT_REPORT.md` predates the user-supplied Render OOM/recovery evidence and says deployment was not completed. That earlier status is not evidence that current Render files are absent. This workspace has no Render Shell, dashboard, or filesystem access, so the current Render files and any `DATA_DIR` override could not be verified.

### What else is needed for a usable restore

- The application source at the matching commit, `backend/requirements.txt`, and `frontend/package-lock.json` are needed to reproduce compatible runtime behavior. Record the deployed Git commit, Python version, and installed backend package versions with the backup. The backend requirements are not a fully locked dependency set.
- Keep environment configuration separate from the data backup. Do **not** copy `backend/.env`, API keys, or credentials into the archive. Re-provision required keys through the authorized secret manager only when needed. `backend/.env.example` is not a credential backup.
- The local ONNX model cache is outside `DATA_DIR`; it is regenerable and may be downloaded again. It is not required for data integrity, but the restore needs network access if local embeddings must initialize.
- To make the existing UI automatically restore a browser's prior conversation, preserve that browser's `chatSessions` and `activeDocId` localStorage values separately and securely. The backend history is still present without these values, but the UI has no endpoint to discover a session by document ID.

## Backup assessment and risks

### What can be recovered now

- **Local machine:** the current local `backend\data` exists and has the components above. It is the live local data directory, not an independently verified backup.
- **Render:** the service uses an ordinary Free filesystem with no configured persistent disk. Data may still exist in the currently running instance if it has not been replaced, but it is not durable and cannot be guaranteed after a restart, redeploy, or instance replacement. An OOM/recovery event alone does not establish whether the files survived. Because the current runtime is not accessible from this workspace, recoverability on Render is **unknown**. If the files matter, do not initiate another restart, deploy, or service stop before a secure off-instance copy has been verified.
- **Existing backups:** no backup script, archive, or snapshot was found in the repository root or application code. The adjacent backup project was intentionally not inspected, so its completeness and restorability are unknown. Do not treat either the local live data folder or the uninspected backup as a verified recovery point.

### Loss and consistency risks

1. A PDF alone is insufficient: document IDs join the PDF filename, registry entry, Chroma metadata/vector IDs, chat sessions, and citations. Re-uploading creates a new ID and may remove the original conversation.
2. The whole `chroma` directory is required. Copying only `chroma.sqlite3` can omit vector segments/index data and make documents unsearchable.
3. Chat history is separate JSON. Citations are stored in assistant messages and refer to document IDs and pages; losing or mismatching registry/PDF/vector data can orphan them.
4. The registry, chat JSON, PDFs, and Chroma collection are not committed together as one cross-store transaction. Stop writes and wait for ingestion to finish before making one consistent backup.
5. On startup, `DocumentStore` changes `uploading` or `processing` records to `failed`. It refuses an invalid registry. `ChatStore` treats malformed chat JSON as an empty history; a later write could then replace the malformed history with empty data. Validate the archive before starting the application, and never test directly against the only backup copy.
6. A `ready` status alone is not proof the corresponding Chroma vectors are present. Verify collection data and issue real retrieval queries after restoration.
7. LocalStorage is browser-specific. If its map is lost, server-side history may still exist but the current frontend may create a new empty session rather than find the old one.
8. The Free Render filesystem is ephemeral. A backup left only in the same instance is not a backup.

## Exact backup procedure

Do not run this procedure until authorized. First choose a private, encrypted destination outside the project folder and outside the existing backup project. Do not proceed if there is no approved destination.

### Local Windows copy

1. Stop using the app, wait until every document is `ready` or `failed`, and gracefully stop the backend (Ctrl+C in its terminal). Do not copy while a PDF upload, ingestion, chat, or clear/delete request is running.
2. From the repository root in PowerShell, set `$BackupBase` to an approved encrypted destination. The script below creates a new timestamped folder and refuses to overwrite an existing one. It copies only `backend\data`, not `.env` or application secrets.

```powershell
$ErrorActionPreference = 'Stop'
$Source = (Resolve-Path -LiteralPath '.\backend\data').Path
$BackupBase = 'E:\EncryptedBackups' # Replace with the approved private destination.
if (-not (Test-Path -LiteralPath $BackupBase -PathType Container)) {
    throw "Backup destination does not exist: $BackupBase"
}

$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupRoot = Join-Path $BackupBase "rag-pdf-chatbot-recovery-$Stamp"
if (Test-Path -LiteralPath $BackupRoot) {
    throw "Refusing to overwrite existing backup: $BackupRoot"
}
$BackupData = Join-Path $BackupRoot 'data'
New-Item -ItemType Directory -Path $BackupData | Out-Null

Get-ChildItem -LiteralPath $Source -Force |
    ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $BackupData -Recurse }

function Get-DataManifest([string]$Root) {
    $RootPath = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
    Get-ChildItem -LiteralPath $RootPath -File -Recurse | ForEach-Object {
        [pscustomobject]@{
            Path = $_.FullName.Substring($RootPath.Length).TrimStart('\')
            Bytes = $_.Length
            SHA256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
        }
    } | Sort-Object Path
}

$SourceManifest = @(Get-DataManifest $Source)
$BackupManifest = @(Get-DataManifest $BackupData)
$SourceManifest | Export-Csv -NoTypeInformation -Encoding UTF8 -Path (Join-Path $BackupRoot 'source-manifest.csv')
$BackupManifest | Export-Csv -NoTypeInformation -Encoding UTF8 -Path (Join-Path $BackupRoot 'backup-manifest.csv')
$Differences = @(Compare-Object $SourceManifest $BackupManifest -Property Path, Bytes, SHA256)
if ($Differences.Count -gt 0) {
    $Differences | Format-Table
    throw 'Backup verification failed. Preserve both source and backup; do not restore this copy.'
}
Write-Output "Verified backup: $BackupRoot"
```

3. Keep the two manifests with the backup. Store the copy encrypted and separately from the computer that holds the live data. Protect PDF/chat content as private data. Do not send the archive or manifest to a public paste, issue, or repository.
4. Record non-secret runtime metadata separately: Git commit, Python version, `python -m pip freeze`, active embedding provider/model, and date/time. Do not record secret values. For Voyage-indexed data, preserve the exact Voyage model identity and arrange secret provisioning separately.
5. Export the original browser's `chatSessions` and `activeDocId` values using browser Developer Tools → Application/Storage → Local Storage, if automatic restoration in that same browser is required. Keep this export private; never publish session IDs.

### Render copy (only if the live filesystem is still accessible)

Do not stop/restart/redeploy the service first. Pause uploads and chat activity, wait until all documents are `ready` or `failed`, and ensure no request or background ingestion is active. Only then make an off-instance copy from a shell attached to the live service. The default path below is conditional; use the runtime path printed by the command above.

```sh
cd /opt/render/project/src/backend
DATA_DIR="$(python -c 'from app.config import settings; print(settings.DATA_DIR)')"
test -d "$DATA_DIR" || { echo "DATA_DIR is unavailable"; exit 1; }
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE="$HOME/rag-pdf-chatbot-data-$STAMP.tar.gz"
tar -C "$(dirname "$DATA_DIR")" -czf "$ARCHIVE" "$(basename "$DATA_DIR")"
sha256sum "$ARCHIVE"
```

Transfer the archive to a user-approved private encrypted destination before any service restart or instance replacement. For example, if an approved private S3 bucket, AWS CLI v2, and authorized IAM access already exist:

```sh
aws s3 cp "$ARCHIVE" "s3://<private-bucket>/rag-pdf-chatbot/$STAMP/$(basename "$ARCHIVE")" \
  --sse aws:kms --sse-kms-key-id "<approved-kms-key-id>"
```

Download it to the isolated recovery host and compare its `sha256sum` with the checksum recorded on Render. Verify the archive contents with `tar -tzf "$ARCHIVE"` before extraction. Do not use a public bucket or paste/upload service. If live shell access or an authorized secure transfer path is unavailable, the Render data cannot be certified as backed up; stop and request access rather than restarting the service.

## Backup integrity checks

Before any restore:

1. Compare source/backup file manifests and SHA-256 hashes. The local PowerShell procedure does this and fails on any difference.
2. Check that the copy includes all four required elements: `pdfs\`, the complete `chroma\` directory, `documents.json`, and `chat_history.json`.
3. Parse both JSON files and validate IDs and references without launching the app. A basic read-only check from PowerShell, with `$DataCopy` set to the copied data directory:

```powershell
$env:VERIFY_DATA_DIR = $DataCopy
@'
import json
import os
from pathlib import Path

root = Path(os.environ["VERIFY_DATA_DIR"])
docs = json.loads((root / "documents.json").read_text(encoding="utf-8"))
sessions = json.loads((root / "chat_history.json").read_text(encoding="utf-8"))
assert isinstance(docs, dict), "documents.json must contain an object"
assert isinstance(sessions, dict), "chat_history.json must contain an object"

for doc_id, doc in docs.items():
    assert doc.get("id") == doc_id, f"Registry ID mismatch: {doc_id}"
    assert (root / "pdfs" / f"{doc_id}.pdf").is_file(), f"Missing PDF for {doc_id}"
    assert isinstance(doc.get("collection"), str), f"Missing collection for {doc_id}"
    assert isinstance(doc.get("embedding_provider"), str), f"Missing provider for {doc_id}"

for session_id, session in sessions.items():
    assert session.get("session_id") == session_id, f"Session ID mismatch: {session_id}"
    doc_id = session.get("document_id")
    assert doc_id in docs, f"Session references missing document: {session_id}"
    for message in session.get("messages", []):
        if message.get("role") == "assistant":
            for source in message.get("sources", []):
                assert source.get("document_id") == doc_id, f"Citation document mismatch: {session_id}"
                assert isinstance(source.get("page"), int) and source["page"] > 0

print(f"JSON/reference checks passed: {len(docs)} documents, {len(sessions)} sessions")
'@ | python -
if ($LASTEXITCODE -ne 0) {
    throw 'JSON/reference validation failed. Preserve the archive and do not start the app.'
}
Remove-Item Env:\VERIFY_DATA_DIR
```

The environment variable above is process-scoped to that PowerShell session and is used only by the future validation command; it is not a project or Render setting. Run this only on a copied backup, not on the sole archive. Keep the archive unchanged if any assertion fails.

4. Record whether each registry document is `ready`, then compare the expected ready chunk counts against Chroma collection counts using the matching installed ChromaDB version. Run this from the matching backend environment with `$env:VERIFY_DATA_DIR` set as above; it reads only the copied data:

```powershell
@'
import json
import os
from collections import defaultdict
from pathlib import Path

import chromadb

root = Path(os.environ["VERIFY_DATA_DIR"])
docs = json.loads((root / "documents.json").read_text(encoding="utf-8"))
expected = defaultdict(int)
for doc in docs.values():
    if doc.get("status") == "ready":
        expected[doc["collection"]] += int(doc.get("chunks", 0))

client = chromadb.PersistentClient(path=str(root / "chroma"))
for name, expected_count in sorted(expected.items()):
    actual_count = client.get_collection(name=name).count()
    print(f"{name}: expected ready vectors={expected_count}, actual collection vectors={actual_count}")
    if actual_count != expected_count:
        raise SystemExit(f"Vector-count mismatch in {name}")
print("Chroma collection count checks passed")
'@ | python -
if ($LASTEXITCODE -ne 0) {
    throw 'Chroma validation failed. Preserve the archive and do not start the app.'
}
```

This total-count check assumes every vector in a collection belongs to a registry document in `ready` state. Any mismatch—including orphaned or partial vectors—is a failure to investigate, not a reason to delete or rebuild data. Also verify a real per-document retrieval in the isolated restore. Do not run ingestion or rebuild an index as part of backup verification.
5. Keep the source data and original archive unchanged until the isolated restore has passed all checks.

## Isolated restoration and verification

Do not restore over the live `backend\data`, the original archive, or the adjacent backup project. Use a new isolated checkout/copy of the matching application commit and a new empty data directory.

1. Verify the archive checksum before extraction. Extract into a fresh recovery folder. For a `tar.gz` archive in PowerShell:

```powershell
$RestoreRoot = 'C:\RAG-Recovery\validation-20261209' # Choose a new empty path.
if (Test-Path -LiteralPath $RestoreRoot) {
    throw "Refusing to overwrite existing restore path: $RestoreRoot"
}
New-Item -ItemType Directory -Path $RestoreRoot | Out-Null
tar -xzf 'E:\EncryptedBackups\rag-pdf-chatbot-data-<timestamp>.tar.gz' -C $RestoreRoot
```

The archive contains a top-level `data` directory. Point the isolated backend at the extracted copy, never at the archive itself:

```powershell
$env:DATA_DIR = Join-Path $RestoreRoot 'data'
Set-Location 'C:\RAG-Recovery\rag-pdf-chatbot\backend' # Matching code checkout.
python -c "from app.config import settings; print(settings.DATA_DIR)"
```

Set the embedding provider and exact model to match the document registry/collection. Existing local vectors require `EMBEDDING_PROVIDER=local`; Voyage vectors require `EMBEDDING_PROVIDER=voyage`, the exact original `VOYAGE_MODEL`, and a securely provisioned `VOYAGE_API_KEY`. Supply the LLM key only through the isolated environment's approved secret mechanism if testing answer generation. Never print keys or copy `.env` into the archive. Do not combine local and Voyage vectors under a mismatched provider.

2. Repeat JSON/reference and SHA-256 checks on the extracted copy. Confirm all expected documents have matching PDF files and Chroma collections before starting the API. Starting the app can change records that were `uploading` or `processing` to `failed`; use only this disposable recovery copy.
3. Start the isolated backend against the copied `DATA_DIR`:

```powershell
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

In another PowerShell window, check health and document inventory:

```powershell
Invoke-RestMethod 'http://127.0.0.1:8000/api/health'
$restored = Invoke-RestMethod 'http://127.0.0.1:8000/api/documents'
$restored | Select-Object id, name, status, pages, chunks, embedding_provider
```

Confirm the document IDs, names, statuses, pages, and chunk counts match the backup registry. `GET /api/health` alone does not verify storage or search.

4. Check a previously saved session and its citations. Use the actual IDs from the restored `chat_history.json`; keep them private:

```powershell
$DocumentId = '<document-id-from-restored-registry>'
$SessionId = '<session-id-from-restored-chat-history>'
$history = Invoke-RestMethod "http://127.0.0.1:8000/api/chat/session/$SessionId`?document_id=$DocumentId"
$history.messages | Select-Object role, content, sources
```

Verify the session references the expected document, messages are in order, and each persisted source has the expected `document_id`, `document_name`, page, and snippet. This endpoint reads saved history and should not call an LLM.

5. Test actual search without re-indexing. For each important `ready` document, submit a known-answer question through `POST /api/chat` using the matching embedding provider/model and an available LLM credential. Use the isolated copy and a fresh `request_id`; this appends only to the recovery copy's chat history. Confirm the answer is grounded in the expected PDF and `sources` cites the correct document ID and page. If the document was indexed with Voyage, the test needs working Voyage credentials; if its local ONNX cache is missing, it may need to download the local model. A successful health check or document listing is not a search test.

```powershell
$Body = @{
    document_id = $DocumentId
    question = '<known-answer question from this PDF>'
    session_id = $SessionId
    request_id = [guid]::NewGuid().ToString()
} | ConvertTo-Json
$answer = Invoke-RestMethod -Uri 'http://127.0.0.1:8000/api/chat' `
    -Method Post -ContentType 'application/json' -Body $Body
$answer | ConvertTo-Json -Depth 10
```

Confirm `answer`, `session_id`, and each `sources` entry. If retrieval returns no sources for a question known to be answered in the PDF, treat search verification as failed and investigate provider/model mismatch or missing vectors; do not re-index as a test.
6. For frontend restoration, run the matching frontend against the isolated backend. `frontend/vite.config.js` proxies `/api` to `http://127.0.0.1:8000`:

```powershell
Set-Location 'C:\RAG-Recovery\rag-pdf-chatbot\frontend' # Matching code checkout.
npm ci
npm run dev -- --host 127.0.0.1
```

Open the displayed local Vite URL in an isolated browser profile. If the browser mapping was preserved, restore `chatSessions` and `activeDocId` there. Confirm the previous conversation and citations display for the matching document. If browser mapping is unavailable, query the history endpoint by the saved IDs as above; the current UI cannot enumerate old sessions by document.
7. Mark recovery successful only after checksum, JSON/reference, document inventory, saved history/citations, and real retrieval checks all pass. Keep the original archive immutable and retain the isolated copy until a separately approved production recovery or migration.

## Approval gates

- Do not back up or restore until a secure destination and access to the relevant live data source are confirmed.
- Do not restart, redeploy, stop, or replace the Render instance before copying any potentially recoverable ephemeral data.
- Do not overwrite any existing `DATA_DIR`, backup, document, collection, or history file.
- Do not re-index as part of backup or restore verification.
- Do not put credentials in this report, shell history, archives, or Git.

The repository worktree already showed a separate modification to `backend/.env.example`; it was left untouched. No secrets were read.
