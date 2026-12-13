# Codex Desktop (Tauri 2) — Spesifikasi Teknis

Status: draft untuk implementasi
Tanggal: 2026-12-09
Cakupan rilis: MVP core chat
Target platform: Windows, macOS, Linux (prioritas pengembangan: Windows)

---

## 1. Ringkasan

Codex Desktop adalah klien GUI native untuk engine Codex yang sudah ada. Aplikasi ini **tidak**
memport kode `ratatui` dari TUI dan **tidak** menautkan `codex-core` secara langsung. Aplikasi
adalah klien JSON-RPC dari `codex app-server`, jalur yang sama yang dipakai TUI, ekstensi VS Code,
dan Codex Desktop resmi.

Konsekuensinya:

- Seluruh logika agent, sandbox, approval, model, MCP, skills, dan penyimpanan riwayat tetap
  dimiliki engine. Desktop hanya menyediakan presentasi dan interaksi.
- Riwayat thread, `config.toml`, kredensial, dan skill **berbagi** direktori home Codex dengan CLI
  dan TUI. Thread yang dimulai di terminal bisa dilanjutkan di desktop, dan sebaliknya.
- Upgrade engine = mengganti binary sidecar dan meregenerasi binding TypeScript. Tidak ada fork
  pada core.

### 1.1 Fakta dasar yang menjadi landasan

| Fakta | Sumber |
| --- | --- |
| TUI adalah klien app-server, bukan pemilik logic | `codex-rs/tui/src/app_server_session.rs:1-4` |
| Transport tersedia: `stdio://` (default), `unix://`, `ws://IP:PORT`, `off` | `codex-rs/cli/src/main.rs:589-596` |
| Framing stdio = satu objek JSON per baris (NDJSON) | `codex-rs/app-server-transport/src/transport/stdio.rs:59-73` |
| Handshake = request `initialize`, lalu notifikasi `initialized` | `codex-rs/app-server-protocol/src/protocol/common.rs:531`, `:2273-2275` |
| Listener WebSocket menolak request yang membawa header `Origin` | `codex-rs/app-server-transport/src/transport/websocket.rs:100-114` |
| Binding TypeScript resmi bisa digenerate | `codex app-server generate-ts <out_dir>` (`cli/src/main.rs:721-734`) |
| Skala UI TUI yang tidak akan diporting | `codex-rs/tui/src`: 1.400 file `.rs`, ±573k baris (termasuk test/snapshot) |
| Ukuran protocol v2 | ±720 tipe TS, ±196 method request klien, 8 request server→klien, ±89 notifikasi |

---

## 2. Keputusan arsitektur

### ADR-001 — Desktop sebagai klien `codex app-server`

**Dipilih.** Reuse engine lewat protocol JSON-RPC.

Alternatif yang ditolak:

- **Bungkus TUI dalam terminal (PTY + xterm.js).** Cepat, tetapi tidak menghasilkan UX native:
  scroll, seleksi, drag-drop, dan approval modal tetap terbatas pada grid karakter.
- **Tautkan `codex-core` langsung + IPC sendiri.** Kontrol maksimal, tetapi harus meniru
  `event_mapping`, `thread_history`, dan mengejar API internal yang tidak stabil. Biaya
  pemeliharaan tertinggi.

### ADR-002 — Sidecar stdio, binary bundled

**Dipilih.** Binary `codex` dikirim bersama aplikasi dan dijalankan sebagai child process dengan
transport `stdio://`.

Alasan:

- Tanpa port TCP, tanpa token, tanpa permukaan serangan jaringan.
- Tidak bergantung pada `codex` yang terpasang di `PATH`.
- Sesuai dengan cara TUI dan klien Desktop resmi berkomunikasi dengan engine.

Alternatif yang ditolak untuk MVP:

- **Daemon WebSocket lokal.** Dibutuhkan untuk multi-window, background work, dan remote control,
  tetapi menambah pengelolaan port, PID, dan autentikasi. Ditunda ke fase lanjutan.

### ADR-003 — Frontend React 19 + Vite + TypeScript

**Dipilih.** React 19 + Vite + TypeScript, tanpa Next.js pada MVP.

Alasan:

- Hanya satu window dan satu alur, jadi SSR/router framework tidak memberi nilai.
- Binding protocol dari `generate-ts` bisa langsung dipakai sebagai tipe.
- Ekosistem paling matang untuk tiga kebutuhan tersulit aplikasi ini: virtualisasi list panjang
  (`@tanstack/react-virtual`), markdown streaming, dan embed terminal (`xterm.js`).
- Next.js tetap opsi bila nanti butuh routing, tetapi menambah server runtime yang tidak diperlukan
  di dalam Tauri.

Konsekuensi teknis:

- State memakai `useSyncExternalStore` + store eksternal biasa (atau Zustand). **Bukan** Context,
  karena delta datang sangat deras dan Context memicu re-render seluruh tree.
- Modal/popover memakai Radix (atau shadcn/ui) agar fokus, escape, dan ARIA tidak ditulis ulang.

### ADR-004 — Streaming lewat `Channel`, bukan event global

**Dipilih.** Delta token dan output command dikirim melalui `tauri::ipc::Channel` per window,
bukan `emit` global.

Alasan: notifikasi `item/agentMessage/delta` dan `item/commandExecution/outputDelta` bisa datang
ratusan kali per detik. Channel memberi backpressure dan ordering per window; event global
memaksa serialisasi ke semua listener.

---

## 3. Ruang lingkup MVP

### 3.1 Termasuk

1. Melihat daftar thread, mencari, membuka, dan memulai thread baru.
2. Mengirim pesan dan melihat streaming jawaban, reasoning, command, diff, dan tool call.
3. Menyetujui atau menolak command, perubahan file, permintaan izin, dan pertanyaan model.
4. Memilih model, reasoning effort, dan permission profile.
5. Membaca dan menulis sebagian `config.toml` lewat UI.
6. Melihat token usage, rate limit, dan error.

### 3.2 Tidak termasuk (ditunda)

Voice/realtime, remote control, marketplace plugin, browser MCP, review/Guardian, queue, goal,
section, side chat, subagent, terminal panel, worktree browser, multi-window, auto-update penuh.

### 3.3 Definisi "MVP selesai"

Seorang pengguna bisa menyelesaikan satu tugas nyata dari awal sampai akhir — membuka folder,
meminta perubahan kode, menyetujui command yang diminta, melihat diff, dan menghentikan turn —
tanpa membuka terminal.

---

## 4. Arsitektur runtime

```
┌──────────────────────────── Tauri Window ────────────────────────────┐
│  WebView (React 19)                                                  │
│    invoke("rpc_request", { method, params })  ───────────┐           │
│    Channel<AppEvent>                          ◄──────────┼───┐       │
└──────────────────────────────────────────────────────────┼───┼───────┘
                                                           │   │
┌────────────────────────── Rust core ─────────────────────▼───┴───────┐
│  RpcHub                                                              │
│    ├── request table: id → oneshot sender                            │
│    ├── pending server requests: approval/elicitation/user-input      │
│    ├── notification router → Channel + state cache                   │
│    └── supervisor: spawn, restart, shutdown                          │
│                                                                      │
│  Child process: codex app-server --listen stdio://                   │
│    stdin  ◄── satu JSON + "\n" per pesan                             │
│    stdout ──► satu JSON + "\n" per pesan                             │
│    stderr ──► log file + error surface                               │
└──────────────────────────────────────────────────────────────────────┘
```

### 4.1 Siklus hidup proses

1. Aplikasi start → baca konfigurasi lokal (cwd terakhir, ukuran window, model terakhir).
2. Spawn sidecar dengan `cwd` = folder proyek aktif, env diwarisi, tambah `RUST_LOG` terkendali.
3. Lakukan handshake. Bila gagal dalam 10 detik → tampilkan layar diagnostik, jangan retry diam-diam.
4. Health check ringan: kirim `server/diagnostics` setiap 30 detik saat idle.
5. Saat window ditutup: kirim shutdown, tunggu 3 detik, lalu terminate child.
6. Bila sidecar mati mendadak: tandai semua request pending sebagai gagal, tampilkan banner
   "engine berhenti", tawarkan restart. Jangan auto-restart tanpa persetujuan karena bisa
   menggandakan turn yang sedang berjalan.

### 4.2 Handshake

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
  "clientInfo":{"name":"codex-desktop","title":"Codex Desktop","version":"0.1.0"},
  "capabilities":{"experimentalApi":false,"requestAttestation":false}
}}
```

Setelah menerima result, kirim notifikasi tanpa `id`:

```json
{"jsonrpc":"2.0","method":"initialized"}
```

Catatan:

- `capabilities.experimentalApi` dimatikan pada MVP. Method eksperimental tidak akan tersedia.
  Ini disengaja: mengurangi permukaan yang belum stabil.
- `capabilities.optOutNotificationMethods` dapat dipakai untuk mematikan notifikasi berfrekuensi
  tinggi yang belum dirender (misalnya `thread/readState/changed` pada MVP).
- `clientInfo.name` sebaiknya stabil dan unik agar telemetri engine bisa membedakan klien.

---

## 5. Kontrak JSON-RPC

### 5.1 Amplop

| Bentuk | Contoh | Penanganan |
| --- | --- | --- |
| Request | `{"jsonrpc":"2.0","id":7,"method":"thread/start","params":{...}}` | dicocokkan ke `id` |
| Response | `{"jsonrpc":"2.0","id":7,"result":{...}}` atau `{"id":7,"error":{...}}` | selesaikan promise |
| Notification | `{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{...}}` | route ke UI |
| Server request | `{"jsonrpc":"2.0","id":"a1","method":"item/commandExecution/requestApproval","params":{...}}` | masuk antrean approval, **wajib** dijawab |

Aturan implementasi:

- `id` dari klien berupa integer yang selalu naik. `id` dari server bisa integer atau string;
  simpan sebagai nilai opaque, jangan diparse.
- Balasan untuk server request memakai bentuk response dengan `id` yang sama.
- Semua method yang tidak dikenal harus diabaikan dengan log, bukan membuat koneksi berhenti.
- Error JSON-RPC dipetakan ke tipe `RpcError { code, message, data }` dan ditampilkan apa adanya
  untuk kasus yang belum ditangani.

### 5.2 Server→klien request yang harus ditangani

| Method | Kapan muncul | Aksi UI |
| --- | --- | --- |
| `item/commandExecution/requestApproval` | model ingin menjalankan shell | modal command, tampilkan `command`, `cwd`, `commandActions`, `reason` |
| `item/fileChange/requestApproval` | model ingin menulis file | modal diff |
| `item/permissions/requestApproval` | permintaan izin tambahan | modal izin |
| `item/tool/requestUserInput` | model mengajukan pertanyaan | form pertanyaan |
| `mcpServer/elicitation/request` | MCP server butuh input | form generik |
| `item/tool/call` | dynamic tool | MVP: tolak dengan pesan jelas |
| `account/chatgptAuthTokens/refresh` | token kedaluwarsa | MVP: tampilkan "login ulang" |
| `attestation/generate` | opt-in, tidak aktif | abaikan |

### 5.3 Notifikasi yang dirender pada MVP

`thread/started`, `thread/status/changed`, `thread/name/updated`, `turn/started`, `turn/completed`,
`turn/diff/updated`, `turn/plan/updated`, `item/started`, `item/completed`,
`item/agentMessage/delta`, `item/reasoning/summaryTextDelta`, `item/reasoning/textDelta`,
`item/plan/delta`, `item/commandExecution/outputDelta`, `item/commandExecution/terminalInteraction`,
`item/fileChange/outputDelta`, `item/mcpToolCall/progress`, `thread/tokenUsage/updated`,
`account/rateLimits/updated`, `account/updated`, `warning`, `error`, `configWarning`,
`deprecationNotice`, `serverRequest/resolved`.

Notifikasi lain dicatat ke log dan diabaikan sampai fasurnya dibangun.

---

## 6. Model data

### 6.1 Entitas inti

```ts
Thread {
  id, sessionId, forkedFromId, parentThreadId
  preview, name, cwd, model, modelProvider, reasoningEffort
  status: {type:"notLoaded"} | {type:"idle"} | {type:"active", activeFlags} | {type:"systemError"}
  createdAt, updatedAt, recencyAt
  gitInfo, source, turns
}

Turn {
  id, clientTurnId, rootTurnId
  items: ThreadItem[]
  itemsView          // seberapa lengkap items sudah dimuat
  status             // inProgress | completed | interrupted | failed
  error, startedAt, completedAt, durationMs
}
```

### 6.2 State store frontend

| Store | Bentuk | Catatan |
| --- | --- | --- |
| `connection` | `{status, pid, serverVersion, lastError}` | `status`: starting/ready/degraded/dead |
| `threads` | `Map<string, Thread>` | metadata saja, `turns` dikosongkan |
| `activeThreadId` | `string \| null` | |
| `turnsByThread` | `Map<string, string[]>` | urutan turn |
| `itemsById` | `Map<string, ThreadItem>` | sumber kebenaran render |
| `itemOrderByTurn` | `Map<string, string[]>` | urutan item dalam turn |
| `streamBuffers` | `Map<string, string>` | **non-reaktif**, di-flush per frame |
| `approvals` | `Map<RequestId, ServerRequest>` | antrean modal |
| `settings` | `{model, effort, serviceTier, approvalPolicy, sandbox, cwd}` | |
| `usage` | `Map<threadId, ThreadTokenUsage>` | |

Aturan:

- `itemsById` hanya diubah oleh `item/started`, `item/completed`, dan hasil hidrasi riwayat.
- Delta **tidak** menulis ke `itemsById` per token. Delta masuk `streamBuffers`, lalu satu kali
  per animation frame digabung ke teks yang dirender.
- Setelah `turn/completed`, buffer dibuang dan item final diambil dari payload notifikasi.

---

## 7. Inventaris fitur dan method

Legenda fase: **M0–M7** = milestone MVP, **L** = lanjutan (pasca-MVP).

### 7.1 Thread dan riwayat

| Fitur | Method | Fase |
| --- | --- | --- |
| Daftar thread | `thread/list` | M2 |
| Cari thread | `thread/search`, `thread/search/stream`, `thread/search/stream/cancel` | M2 (non-stream) / L |
| Buka thread tersimpan | `thread/read` (metadata saja; `includeTurns` deprecated untuk thread paginated) | M2 |
| Riwayat bertahap | `thread/turns/list`, `thread/items/list`, `thread/items/read` | M2 |
| Mulai thread | `thread/start` | M0 |
| Lanjutkan thread | `thread/resume` | M2 |
| Fork | `thread/fork` | L |
| Ganti nama | `thread/name/set` | M2 |
| Arsip / hapus / batal arsip | `thread/archive`, `thread/delete`, `thread/unarchive` | M2 |
| Thread yang sedang dimuat | `thread/loaded/list` | L |
| Status baca | `thread/readState/update` | L |
| Revert | `thread/revert` | L |
| Compact manual | `thread/compact/start` | L |
| Ringkasan memori | `thread/memory/read`, `memory/status` | L |
| Queue pesan | `thread/queue/add|list|update|delete|reorder|start` | L |
| Goal | `thread/goal/get|set|clear` | L |
| Section/folder | `threadSection/list|create|update|delete`, `thread/section/move` | L |
| Attachment | `thread/attachment/add|list|remove`, `thread/attachmentOwner/list` | L |
| Project | `project/list|read|create|import|update|move|delete` | L |

### 7.2 Turn dan streaming

| Fitur | Method / notifikasi | Fase |
| --- | --- | --- |
| Kirim pesan | `turn/start` | M0 |
| Tambah input saat berjalan | `turn/steer` | M4 |
| Hentikan | `turn/interrupt` | M4 |
| Ubah setting saat turn | `turn/settings/update` | L |
| Streaming teks | `item/agentMessage/delta` | M3 |
| Streaming reasoning | `item/reasoning/summaryTextDelta`, `item/reasoning/textDelta`, `item/reasoning/summaryPartAdded` | M3 |
| Streaming plan | `item/plan/delta` | M3 |
| Output command | `item/commandExecution/outputDelta`, `item/commandExecution/terminalInteraction` | M3 |
| Output diff | `item/fileChange/outputDelta`, `item/fileChange/patchUpdated` | M3 |
| Progress MCP | `item/mcpToolCall/progress` | L |
| Diff turn | `turn/diff/updated` | M3 |
| Plan turn | `turn/plan/updated` | M3 |

### 7.3 Interaksi manusia

| Fitur | Method | Fase |
| --- | --- | --- |
| Approval command | `item/commandExecution/requestApproval` | M5 |
| Approval file | `item/fileChange/requestApproval` | M5 |
| Approval izin | `item/permissions/requestApproval` | M5 |
| Pertanyaan model | `item/tool/requestUserInput` | M5 |
| Elisitasi MCP | `mcpServer/elicitation/request` | L |
| Verifikasi biometrik | `userVerification/status|enroll|verify|delete|cancel` | L |

### 7.4 Model, izin, konfigurasi

| Fitur | Method | Fase |
| --- | --- | --- |
| Daftar model | `model/list` | M6 |
| Provider | `modelProvider/list|config/write|default/set|capabilities/read` | L |
| Tier layanan | `serviceTier`, `serviceTierForTurn` pada `turn/start` | M6 |
| Reasoning effort | `effort`, `summary` pada `turn/start` | M6 |
| Profile izin | `permissionProfile/list` | M6 |
| Kebijakan approval | `approvalPolicy` pada `thread/start` / `turn/start` | M6 |
| Sandbox | `sandbox` / `sandboxPolicy` | M6 |
| Baca config | `config/read` | M7 |
| Tulis config | `config/value/write`, `config/batchWrite` | M7 |
| Requirement | `configRequirements/read` | M7 |
| Flag eksperimental | `experimentalFeature/list`, `experimentalFeature/enablement/set` | L |
| Mode kolaborasi | `collaborationMode/list` | L |
| Windows sandbox | `windowsSandbox/setupStart`, `windowsSandbox/readiness` | L |

### 7.5 Workspace

| Fitur | Method | Fase |
| --- | --- | --- |
| Baca file | `fs/readFile` | M3 |
| Tulis file | `fs/writeFile` | L |
| Daftar direktori | `fs/readDirectory` | L |
| Metadata | `fs/getMetadata` | L |
| Pantau perubahan | `fs/watch`, `fs/unwatch`, `fs/changed` | L |
| Cari file (`@mention`) | `fuzzyFileSearch`, `fuzzyFileSearch/sessionStart|sessionUpdate|sessionStop` | M4 |
| Diff terhadap remote | `gitDiffToRemote` | M3 |
| Terminal | `command/exec`, `command/exec/write|terminate|resize`, `command/exec/outputDelta` | L |
| Proses | `process/spawn|writeStdin|kill|resizePty` | L |
| Terminal latar | `thread/backgroundTerminals/list|clean|terminate` | L |

### 7.6 Ekosistem (lanjutan)

`skills/list`, `skills/extraRoots/set`, `skills/config/write`, `hooks/list`, `plugin/*`,
`marketplace/add|remove|upgrade`, `app/list|read|installed`, `mcpServerStatus/list`,
`mcpServer/oauth/login`, `config/mcpServer/reload`, `mcpServer/resource/read`,
`mcpServer/tool/call`, `mcpServer/event/stream/start|stop`.

### 7.7 Account, usage, dan diagnostik

| Fitur | Method | Fase |
| --- | --- | --- |
| Baca akun | `account/read` | M1 |
| Login | `account/login/start`, `account/login/cancel` + notifikasi `account/login/completed` | M1 (hanya bila belum login) |
| Logout | `account/logout` | M7 |
| Rate limit | `account/rateLimits/read`, notifikasi `account/rateLimits/updated` | M7 |
| Usage | `account/usage/read` | L |
| Kredit reset | `account/rateLimitResetCredit/consume` | L |
| Diagnostik | `server/diagnostics` | M1 |
| Feedback | `feedback/upload`, `feedback/save` | L |
| Voice settings | `account/voiceSettings/read|write` | L |
| Realtime voice | `thread/realtime/start|appendAudio|appendText|appendSpeech|stop|list|listVoices` | L |
| Remote control | `remoteControl/enable|disable|status/read|pairing/start|pairing/status|client/list|client/revoke` | L |
| Review | `review/start`, `thread/guardianReview`, `thread/approveGuardianDeniedAction` | L |
| Import agen lain | `externalAgentConfig/detect|import|import/recordHistory|import/readHistories` | L |

---

## 8. Matriks renderer `ThreadItem`

Ada 19 varian. Setiap varian wajib punya komponen dan fallback.

| # | `type` | Komponen | Data yang dipakai | Fase |
| --- | --- | --- | --- | --- |
| 1 | `userMessage` | `UserMessage` | `content[]` (`text`+`text_elements`, `image`, `localImage`, `audio`, `skill`, `mention`) | M3 |
| 2 | `agentMessage` | `AgentMessage` | `text`, `phase`, `moderation`, `memoryCitation` | M3 |
| 3 | `reasoning` | `ReasoningBlock` | `summary[]`, `content[]`; default collapsed | M3 |
| 4 | `plan` | `PlanBlock` | `text` | M3 |
| 5 | `commandExecution` | `CommandCard` | `command`, `cwd`, `status`, `aggregatedOutput`, `exitCode`, `durationMs`, `commandActions`, `processId` | M3 |
| 6 | `fileChange` | `FileChangeCard` | `changes[]`, `status` | M3 |
| 7 | `functionCallOutput` | `ToolOutputBlock` | `name`, `namespace`, `output` (teks atau content items) | M3 |
| 8 | `mcpToolCall` | `McpToolCard` | `server`, `tool`, `status`, `arguments`, `result`, `error`, `durationMs`, `mcpAppUi` | L |
| 9 | `dynamicToolCall` | `DynamicToolCard` | `tool`, `arguments`, `status`, `contentItems`, `success` | L |
| 10 | `collabAgentToolCall` | `CollabAgentCard` | `tool`, `status`, `receiverThreadIds`, `agentsStates` | L |
| 11 | `subAgentActivity` | `SubAgentRow` | `kind`, `agentThreadId`, `agentPath`, `model` | L |
| 12 | `webSearch` | `WebSearchCard` | item `WebSearchItem` (query, aksi) | M3 (read-only) |
| 13 | `imageView` | `ImageView` | `path` | M3 |
| 14 | `imageGeneration` | `ImageGenCard` | item `ImageGenerationItem` | L |
| 15 | `sleep` | `SleepRow` | item `SleepItem` | M3 (ringkas) |
| 16 | `hookPrompt` | `HookPrompt` | `fragments[]` | L |
| 17 | `enteredReviewMode` | `ReviewBanner` | `review` | L |
| 18 | `exitedReviewMode` | `ReviewBanner` | `review` | L |
| 19 | `contextCompaction` | `CompactionDivider` | id | L |

Aturan render:

- Unknown `type` (server lebih baru) → `UnknownItem` yang menampilkan JSON mentah dalam `<details>`.
  **Jangan** crash dan jangan buang item.
- Item dengan `startedAtMs`/`completedAtMs` menampilkan durasi hanya bila `> 1s`.
- Output command dan diff harus di-lazy-render; jangan parse markdown di dalam output shell.
- `aggregatedOutput` bisa sangat besar. Potong di 200 KB untuk tampilan, sediakan tombol
  "buka penuh" yang membaca dari file/log bila tersedia.

---

## 9. Layar dan komponen

### 9.1 Home — daftar thread

- Sidebar kiri: tombol New, pencarian, daftar thread dikelompokkan per recency.
- Setiap baris: nama/preview, cwd (dipangkas), waktu relatif, status (`active` diberi indikator).
- Aksi per baris: rename, archive, delete (dengan konfirmasi).
- Empty state: pilih folder → langsung `thread/start`.

### 9.2 Conversation

```
┌───────────────────────────────────────────────┬──────────────┐
│ Header: nama thread · cwd · git branch        │ Panel detail │
├───────────────────────────────────────────────┤ (opsional)   │
│ Transcript (virtualized)                      │ diff / file  │
│   ...                                         │              │
├───────────────────────────────────────────────┤              │
│ Composer                                      │              │
│ Status bar: model · effort · izin · token     │              │
└───────────────────────────────────────────────┴──────────────┘
```

- Auto-scroll hanya bila pengguna berada di dasar transcript.
- Tombol Stop muncul saat `turn.status = inProgress`; berubah menjadi "kirim sebagai steer"
  bila user mengetik saat turn berjalan (M4).
- Diff turn ditampilkan sebagai chip di atas composer, membuka panel detail.

### 9.3 Approval modal

Satu modal per request, ditumpuk bila ada beberapa. Isi minimal:

- Jenis aksi dan ringkasan satu baris.
- Command atau daftar file yang berubah.
- Alasan permintaan (`reason`) bila ada.
- Tombol: **Deny** (default fokus), **Allow once**, **Allow for session** (bila server menawarkan
  `proposedExecpolicyAmendment`).

Aturan: tidak ada auto-approve, tidak ada "remember" di luar yang ditawarkan server, dan modal
tidak boleh bisa ditutup dengan klik di luar.

### 9.4 Popover model dan izin

- Model: daftar dari `model/list`, dikelompokkan per provider, menampilkan capability dan harga
  bila tersedia.
- Effort: minimal/low/medium/high mengikuti `ReasoningEffortOption` untuk model terpilih.
- Izin: daftar dari `permissionProfile/list`, dengan deskripsi konsekuensi.

### 9.5 Settings

Tab: General (cwd default, tema), Model, Permissions, Config (editor key-value), Experimental
(read-only pada MVP), About (versi app, versi engine, path log).

---

## 10. Alur data

### 10.1 Kirim pesan

```
UI: tombol Send
 → invoke("rpc_request", {method:"turn/start", params:{threadId, input:[{type:"text",text,text_elements:[]}]}})
 → Rust menulis NDJSON ke stdin
 → response {turn}
 → notifikasi turn/started, item/started (userMessage), ...
 → delta masuk Channel → buffer → render
 → item/completed (agentMessage)
 → turn/completed
```

### 10.2 Approval

```
→ server request item/commandExecution/requestApproval (id="a1")
→ Rust menyimpan di pending, kirim ke UI lewat Channel (AppEvent::ServerRequest)
→ UI menampilkan modal
→ user memilih
→ invoke("rpc_respond", {id:"a1", result:{decision:"accept"}})
→ Rust menulis response dengan id "a1"
→ server melanjutkan, item/commandExecution/outputDelta mengalir
```

Bila UI reload atau window ditutup saat modal terbuka, request tetap pending di Rust. Saat window
baru terhubung, kirim ulang seluruh antrean pending. Jangan pernah menjawab otomatis.

### 10.3 Resume dan hidrasi riwayat

```
thread/read {threadId}                            → metadata (tanpa turns)
thread/turns/list {threadId, limit, cursor}       → halaman turn, descending
thread/items/list {threadId, turnId, limit, cursor} → item per turn, ascending
```

`includeTurns: true` masih diterima server tetapi sudah deprecated untuk thread paginated. Jangan
dipakai untuk hidrasi penuh; pakai jalur paging di atas.

Aturan: render dari metadata dulu (judul, cwd, status), lalu isi item secara bertahap dari bawah.
Jangan menunggu seluruh riwayat sebelum menampilkan apa pun.

---

## 11. Keamanan

| Area | Keputusan |
| --- | --- |
| Approval | Satu-satunya gerbang eksekusi. Tidak ada jalur kode yang menjawab `accept` tanpa aksi pengguna. |
| Sidecar | Binary ikut di bundle, diverifikasi checksum saat build; tidak diambil dari `PATH` saat runtime. |
| WebView | CSP ketat; tidak ada remote origin. Semua aset lokal. |
| IPC | `capabilities/default.json` minimal: hanya command yang dipakai. Tidak mengekspos `shell` generik ke webview. |
| Path | Semua path dari server diperlakukan sebagai data. Jangan pernah menggabungkan string path di frontend untuk operasi file. |
| Log | Jangan menulis isi prompt, output command, atau token ke log kecuali mode debug eksplisit. |
| Kredensial | Dimiliki engine di home Codex. Desktop tidak menyimpan token sendiri pada MVP. |
| Update | Sidecar dan app di-update bersama; versi protocol dicatat di `about`. |

---

## 12. Performa

Anggaran:

| Metrik | Target |
| --- | --- |
| Waktu buka thread dari cache | < 150 ms |
| Waktu render frame saat streaming | < 16 ms |
| Memori dengan 2.000 item | < 400 MB |
| Delta per detik yang mampu diproses | ≥ 2.000 tanpa drop |

Teknik wajib:

1. Transcript virtualized (windowing), bukan render semua item.
2. Delta di-batch per animation frame.
3. Markdown hanya diparse untuk item yang terlihat; cache hasil per `item.updatedAt`.
4. Output command besar dipotong dan di-lazy.
5. Hindari menyimpan string besar di React state; simpan di `Map` di luar React dan ekspos lewat
   `useSyncExternalStore` dengan penghitung revisi.

---

## 13. Error dan edge case

| Kasus | Perilaku |
| --- | --- |
| Sidecar gagal start | Layar diagnostik: path binary, exit code, 20 baris stderr terakhir, tombol retry |
| Sidecar mati saat turn | Banner, semua request pending gagal, turn ditandai terputus; jangan auto-restart |
| Handshake timeout | Sama seperti gagal start |
| Protocol terlalu baru | Deteksi method/tipe tidak dikenal, tampilkan peringatan versi, tetap jalan dengan fallback |
| `experimentalApi` dibutuhkan | Tampilkan "fitur ini butuh API eksperimental" dan jangan kirim request |
| Model error / rate limit | Tampilkan pesan dari `TurnError.codexErrorInfo` dan tawarkan ganti model |
| Turn diinterupsi | Tandai item yang belum selesai sebagai `interrupted`, bukan `failed` |
| Approval datang saat window tertutup | Tetap pending di Rust; tampilkan saat window kembali |
| Dua window (nanti) | Satu `RpcHub`, banyak subscriber; approval diklaim satu window untuk mencegah double-answer |
| React StrictMode (dev) | Effect jalan dua kali; subscribe/unsubscribe Channel harus idempotent, dan sidecar tidak boleh di-spawn dari effect komponen |
| Folder tanpa trust | Tampilkan peringatan sebelum `thread/start`; jangan menulis config proyek |

---

## 14. Strategi pengujian

| Lapis | Isi |
| --- | --- |
| Unit (Rust) | Parser NDJSON, korelasi `id`, antrean server request, restart supervisor |
| Kontrak | Rekam fixture JSON asli dari `codex app-server` untuk skenario: start thread, satu turn penuh, approval accept, approval deny, turn interrupt, resume |
| Unit (React) | Reducer item, buffer delta, urutan item, fallback unknown type (Vitest + React Testing Library) |
| Integrasi | Sidecar palsu (script yang mengeluarkan NDJSON tetap) untuk menguji UI tanpa memanggil model |
| E2E | Satu skenario nyata per rilis: kirim prompt, setujui satu command, verifikasi file berubah |
| Regresi schema | CI membandingkan `generate-ts` dengan binding yang di-commit; gagal bila berbeda |

---

## 15. Packaging dan distribusi

- Binary sidecar: `src-tauri/binaries/codex-<target-triple>[.exe]`, didaftarkan di
  `bundle.externalBin`.
- Nama target triple harus sama dengan yang diharapkan Tauri; salah nama = sidecar tidak ditemukan
  saat runtime.
- Versi yang di-commit: `protocol.version` (commit/tag codex) + hash binding TS.
- Build matrix: Windows x64 lebih dulu, lalu macOS universal, lalu Linux AppImage.
- Code signing dan notarization disiapkan sebelum distribusi ke pengguna luar.
- Auto-update ditunda; MVP cukup dengan installer manual.

---

## 16. Roadmap dan acceptance criteria

| Milestone | Lingkup | Selesai bila |
| --- | --- | --- |
| M0 Spike | Sidecar + handshake + `thread/start` + `turn/start` + render delta | Pesan "hello" dijawab streaming di window |
| M1 Shell | Hub Rust, Channel, error surface, `account/read`, `server/diagnostics` | Sidecar mati tidak membuat UI hang; status akun tampil |
| M2 Thread | list/search/read/resume/rename/archive/delete, hidrasi bertahap | Thread lama terbuka dengan riwayat lengkap dan pagination |
| M3 Transcript | 19 varian item, markdown, diff, command, virtualisasi | 1.000+ item tetap 60fps; unknown type tidak crash |
| M4 Composer | text, multiline, image, mention, skill, steer, interrupt | Semua jalur input menghasilkan `turn/start` yang valid |
| M5 Approval | command, file, izin, pertanyaan; replay saat reconnect | Accept/deny tercatat dan agent melanjutkan/berhenti sesuai |
| M6 Model & izin | model, effort, tier, permission profile | Ganti model/effort/izin berlaku tanpa restart |
| M7 Polish | config read/write, usage, rate limit, warning, error | Satu tugas nyata selesai tanpa terminal |

Estimasi kasar 1 developer: 3–4 minggu untuk M0–M7.

---

## 17. Non-goal MVP

Voice/realtime · remote control · marketplace plugin · Apps `codex_apps` · browser MCP ·
review/Guardian · queue · goal · section · side chat · subagent · terminal panel · worktree
browser · multi-window · auto-update · telemetri produk · tema kustom lanjutan · aksesibilitas
screen reader tingkat lanjut.

---

## 18. Risiko

| Risiko | Dampak | Mitigasi |
| --- | --- | --- |
| Protocol masih eksperimental | Field berubah antar rilis | Pin versi, commit binding, CI diff, fallback unknown type |
| Approval salah desain | Command hang atau eksekusi tak diinginkan | Uji reconnect dan replay; deny sebagai default fokus |
| Delta membanjiri UI | Frame drop, memori naik | Buffer + rAF + virtualisasi; ukur di M3 |
| Riwayat besar | Buka thread lambat | Hidrasi bertahap dari `thread/items/list` |
| Perbedaan perilaku Windows | Sandbox, path, newline | Uji di Windows lebih dulu; hormati `windowsSandbox/*` |
| Sidecar tidak ditemukan | App tidak bisa dipakai | Cek saat startup + pesan diagnostik jelas |
| Ukuran bundle besar | Distribusi berat | Ukur di M0; pertimbangkan fitur codex yang dimatikan saat build |

---

## 19. Pertanyaan terbuka

1. Apakah thread desktop harus terlihat terpisah dari thread CLI di daftar, atau digabung?
2. Apakah aplikasi perlu memilih folder proyek sebelum `thread/start`, atau langsung memakai cwd
   terakhir?
3. Bagaimana kebijakan trust proyek: tampilkan prompt sendiri atau andalkan engine?
4. Apakah perlu dukungan login di dalam app pada MVP, atau cukup mewarisi sesi CLI?
5. Apakah diff ditampilkan inline di transcript atau hanya di panel samping?

---

## Lampiran A — Peta slash command TUI

Sumber: `codex-rs/tui/src/slash_command.rs:12` (67 command). Ini checklist UX, bukan pemetaan 1:1.

### A.1 Punya padanan method protocol

`model`, `permissions`, `experimental`, `approve`, `memories`, `skills`, `import`, `hooks`,
`review`, `rename`, `new`, `archive`, `delete`, `resume`, `fork`, `compact`, `config`, `recap`
(`thread/sample`), `voice`, `goal`, `diff`, `mention`, `status`, `daemon`, `rc`, `cd`, `pwd`,
`usage`, `debug-config`, `mcp`, `apps`, `plugins`, `logout`, `feedback`, `rollout`, `ps`, `stop`,
`daybreak`, `subagents`.

### A.2 Murni klien/UI (tidak butuh method)

`copy`, `export`, `raw`, `theme`, `title`, `statusline`, `keymap`, `vim`, `tui`, `clear`, `warnings`,
`presets`, `plan` (sebagian), `side`/`btw` (butuh fork), `ide` (butuh context injection).

### A.3 Tidak relevan untuk desktop

`pets`, `dot`, `test-approval`, `quit`, `exit`, `init` (menulis `AGENTS.md` lewat prompt),
`setup-default-sandbox` (wizard terminal), `memory-drop`, `memory-update` (debug).

---

## Lampiran B — Referensi kode

| Topik | Lokasi |
| --- | --- |
| Daftar method dan notifikasi | `codex-rs/app-server-protocol/src/protocol/common.rs:531-2245` |
| Binding TypeScript | `codex-rs/app-server-protocol/schema/typescript/` |
| JSON Schema | `codex-rs/app-server-protocol/schema/json/` |
| Facade yang dipakai TUI | `codex-rs/tui/src/app_server_session.rs` |
| Transport stdio | `codex-rs/app-server-transport/src/transport/stdio.rs` |
| Transport WebSocket + auth | `codex-rs/app-server-transport/src/transport/websocket.rs` |
| Klien Rust | `codex-rs/app-server-client/src/` |
| Perilaku API eksperimental | `codex-rs/app-server/README.md` |
| Slash command TUI | `codex-rs/tui/src/slash_command.rs` |
| Composer TUI (untuk referensi UX) | `codex-rs/tui/src/bottom_pane/chat_composer.rs` |
| Renderer TUI (untuk referensi UX) | `codex-rs/tui/src/chatwidget/rendering.rs`, `history_cell/` |
