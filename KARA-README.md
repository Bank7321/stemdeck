# KARA Play — ร้องคาราโอเกะจาก YouTube

แอปค้นหาเพลงจาก YouTube กดปุ่มเดียว เครื่องของผู้ใช้แยกเสียงนักร้องออก เหลือแค่ดนตรี
สร้างบน [StemDeck](https://github.com/stemdeckapp/stemdeck) (Apache 2.0) — ใช้ backend/pipeline ของเขา เขียน UI ใหม่ทั้งหมด

## รัน (dev)

```bash
uv sync                       # ครั้งแรก (ต้องมี ffmpeg: brew install ffmpeg)
PORT=8765 ./run.sh start      # เปิด http://localhost:8765
./run.sh stop
```

- หน้า KARA = `/` (default) — UI StemDeck เดิมยังอยู่ที่ `/?ui=studio`
- ไฟล์เพลงที่แยกแล้วอยู่ใน `jobs/<job_id>/stems/` (`vocals.wav` + `original.wav` = ดนตรีล้วน)

## สิ่งที่เพิ่มจาก StemDeck

| ไฟล์ | ทำอะไร |
|---|---|
| `app/api/karaoke.py` | API `/api/kara/*` — search (yt-dlp `ytsearch`, ไม่ใช้ API key), home, prepare (สร้าง/ใช้ซ้ำ job ตาม video id), library, lookup |
| `app/api/router.py` | mount router |
| `app/core/models.py` | `Job.karaoke` flag |
| `app/pipeline/runner.py` | job คาราโอเกะ: ข้าม analyze (BPM/key ~50 วิ) + beatgrid, ลบ stem ที่ไม่ใช้ 5 ไฟล์ |
| `app/main.py` | CSP อนุญาต YouTube iframe/script, `/` เสิร์ฟ `static/kara/index.html`, restart แล้วคิวเดินต่อเอง (StemDeck เดิม pause รอกด Start) |
| `app/pipeline/download.py` | ปฏิเสธ Live/ไม่ทราบความยาว ทันที (ไม่งั้นดาวน์โหลดไม่จบ → คิวทั้งหมดค้าง) + ข้อความ error ภาษาไทย |
| `static/kara/` | UI ใหม่: `index.html`, `kara.css`, `kara.js` |

## หลักการทำงาน

1. ค้นหา → `yt-dlp ytsearch20:<คำค้น>` (extract_flat) → การ์ดแบบ YouTube
2. หน้าเพลง → ฝัง YouTube IFrame Player ปกติ (ดู/ฟังต้นฉบับได้ทันที)
3. กด "ทำเป็นคาราโอเกะ" → job: ดาวน์โหลดเสียง → Demucs `htdemucs_6s` → `selected_stems=["vocals"]`
   ทำให้ pipeline เดิมสร้าง `original.wav` = ผลรวม stem ที่ไม่ใช่เสียงร้อง = **ดนตรีล้วน** (ไม่ต้องแตะโค้ด demucs)
4. เสร็จ → frontend โหลด `vocals.wav` + `original.wav` เข้า Web Audio (2 gain) →
   **YouTube mute + เล่นเสียงของเราซ้อนและ sync** (YouTube เป็นนาฬิกา, แก้ drift > 0.25 วิ ทุก 400ms)
5. Slider "เสียงนักร้อง" 0–100% → ร้องเอง / ไกด์เบา ๆ / ฝึกร้อง / ต้นฉบับ
6. วิดีโอที่เจ้าของห้ามฝัง → fallback เล่นเสียงอย่างเดียว + รูปปก
7. **คีย์/เทมโป้** — คีย์ 0 + ความเร็วปกติ = ทางเสียงเต็ม (BufferSource 2 ตัว); ถ้าปรับ → ผสม vocals+ดนตรี
   เป็นบัฟเฟอร์เดียวตามระดับปัจจุบัน แล้วผ่าน SoundTouch (`static/kara/vendor/soundtouch.js`, LGPL-2.1,
   ห้ามแก้ไฟล์ ใช้ dynamic import) ตัวเดียว → 2 แทร็กไม่มีวันเลื่อนกัน; เทมโป้เป็น slider 70–130% ขั้นละ 5% (ทดสอบแล้ว YouTube รับ
   `setPlaybackRate` ค่าละเอียดเช่น 1.1/1.15 ได้จริง) วิดีโอปรับความเร็วตาม
8. **ไมค์** — getUserMedia (ปิด echoCancellation/AGC) → highpass → gain → dry + delay-feedback echo +
   reverb สังเคราะห์ → ลำโพง; slider ระดับไมค์/เอคโค่; ไมค์ยังเปิดค้างข้ามเพลง
9. **คิวเพลง** — localStorage `kara.queue`; ปุ่ม + บนการ์ด/ปุ่มบนหน้าเพลง; เพิ่มแล้ว **เตรียมเพลงล่วงหน้าทันที**;
   sidebar แสดงสถานะพร้อม/กำลังเตรียม เลื่อนลำดับ/ลบ; จบเพลง (YouTube ENDED หรือ engine จบ) → เล่นต่ออัตโนมัติ;
   หน้า `#/queue` + ปุ่ม ⏭
10. **ช่องค้นหาด้านขวาของหน้าเพลง** — ค้นเพลงถัดไปโดยไม่ออกจากเพลงที่กำลังร้อง ทุกผลมีปุ่ม
    "🎤 เตรียมไว้" (แยกเสียงล่วงหน้า) และ "➕ เข้าคิว"; คลิป Live/ยาวเกินกำหนด ปุ่มถูกปิด
11. **ปรับความดังให้เท่ากัน** — `app/pipeline/loudness.py` วัด integrated LUFS (pyloudnorm, BS.1770) ของ
    vocals+original ตอน job เสร็จ (เพลงเก่าวัดย้อนหลังผ่าน `GET /api/kara/loudness/{job}`); frontend ตั้ง master
    gain = −14 LUFS − ค่าที่วัด (จำกัด ±12 dB) + DynamicsCompressor เป็น limiter กันแตก; ตอนฟังต้นฉบับลด
    volume YouTube ตาม (เพิ่มไม่ได้); สวิตช์เปิด/ปิดจำค่าใน localStorage `kara.norm`
12. **เนื้อร้อง (เฟส 1)** — `app/api/lyrics.py`: ค้น LRCLIB อัตโนมัติจากชื่อคลิป (`clean_title` ตัด [Official MV] ฯลฯ
    แล้วลองทั้งชื่อ/แยกซ้าย-ขวาของ "-"), เลือกตัวที่ synced + ชื่อตรงสุด; **offset** หาโดย cross-correlate
    envelope เสียงร้อง (vocals.wav, 100ms) กับ envelope ช่วงที่มีเนื้อร้องใน LRC ช่วง −5…+150 วิ
    (ทนบทพูด/intro ใน MV — ตรวจกับ YouTube caption แล้วคลาดไม่ถึง 0.5 วิ); เก็บ `jobs/<id>/lyrics.json`;
    UI: overlay บนวิดีโอ (บรรทัดก่อน/ปัจจุบัน/ถัดไป), ปุ่มเลื่อน ±0.5 วิ/อัตโนมัติ, ค้นหาเปลี่ยนเพลง, วาง LRC/ข้อความเอง
    ค้นล่วงหน้าตอน job เสร็จ (thread ใน runner) + ค้นหลายคำค้นพร้อมกัน (~0.5 วิ); ตัด zero-width space ในชื่อคลิป;
    offset ถูกจำกัดไม่ให้เลยท้ายคลิป; **fallback = YouTube auto-caption ไทย** (yt-dlp json3, เวลาตรงคลิป ไม่ต้อง offset,
    UI บอกว่าเป็น AI อาจมีคำผิด, ปุ่ม "ใช้ caption YouTube" สลับได้); ผล "ไม่พบ" จะลองใหม่ทุกครั้งที่เปิด (ยกเว้น user กดไม่ใช้)
    **จับจังหวะ (เฟส 1.5, `align_lines`)** — offset ตัวเดียวไม่พอ (MV กับแผ่นต่างกันได้ 4 วิภายในเพลงเดียว) จึงทำ 2 ชั้น:
    (1) ถ้าคลิปมี caption ไทย → DTW จับคู่ข้อความบรรทัด LRC ↔ caption (3-gram Dice, monotonic กันท่อนฮุกซ้ำจับมั่ว,
    ตัด outlier) ได้ anchor 17–22 จุด/เพลง → แมปเวลาแบบ piecewise-linear; ไม่มี caption → envelope offset เดิม
    (2) **snap ทุกบรรทัดเข้า onset เสียงร้องจริง** ใน vocals.wav (ดังหลังเงียบ ≥0.3 วิ, รัศมี ±1.5 วิ, รักษาลำดับ)
    แล้วโชว์นำหน้า 0.15 วิ (`LEAD`) — ตรวจแล้ว onset ตรงกับเสียงจริง (caption ของ YouTube นำหน้าเสียง ~0.9 วิ
    อย่าใช้เป็น ground truth ตรง ๆ) เก็บ `lines` = เวลาในคลิป, `lines_lrc` = เวลาเดิม, `align` = วิธี/สถิติ;
    `offset` หลังจากนี้คือค่าที่ user เลื่อนเองเท่านั้น
    **เฟส 2 (ทำแล้ว 23 ส.ค. 2026) — `app/pipeline/asr.py`**: Whisper large-v3-turbo ผ่าน **MLX** (Apple Silicon) ถอดเสียงจาก
    vocals.wav (~35 วิ/เพลง บน M4 Max) เก็บ `jobs/<id>/asr.json` (มี word timestamps ไว้ทำไฮไลต์คำต่อคำ); รันเป็น
    background thread หลัง job เสร็จ/ตอนเปิดเพลง แล้ว `realign_with_asr()` จับจังหวะใหม่: `phrase_anchors()` จับคู่บรรทัด LRC
    กับหน้าต่าง 1–3 วลี ASR (monotonic + look-ahead) ยึดเวลาวลีแรก → ลำดับความน่าเชื่อถือ asr > captions > envelope;
    ไม่มี LRC/caption → ใช้ข้อความ ASR เป็นเนื้อร้องเลย (source `asr`); frontend poll ทุก 5 วิ ระหว่าง `asr: pending`
    mlx-whisper อยู่ใน pyproject (marker darwin/arm64) → อยู่ใน runtime pack รุ่นถัดไป; เครื่องที่ไม่มี MLX ใช้วิธีเดิมอัตโนมัติ
    ภาษา: `guess_language()` ดูสคริปต์ของเนื้อเพลงที่มี (ไทย ≥30% → th, ละติน ≥80% → en, อื่น ๆ → Whisper เดาเอง) — ทดสอบ
    Daddy Cool: en, 23 segments/10 วิ, anchors 6 (โชว์สดร้องต่างจาก LRC) ; `_ngrams` ตัดช่องว่าง/เครื่องหมาย + lower()
    *ยังไม่ทำ:* ไฮไลต์คำต่อคำ, Windows (faster-whisper/CPU)

13. **คลังเพลง + เพลย์ลิสต์** — หน้า `#/library` มี rail ซ้าย (ทุกเพลง / เพลย์ลิสต์ / สร้างใหม่) รายการแถวละเพลง
    ปุ่ม ▶ เล่นเลย · ➕ คิว · 📂 เพิ่มลงเพลย์ลิสต์ · － เอาออกจากเพลย์ลิสต์ · 🗑 ลบออกจากคลัง (DELETE /api/jobs)
    "เล่นทั้งหมด/เข้าคิวทั้งหมด" ต่อเพลย์ลิสต์; เพลย์ลิสต์เก็บใน localStorage `kara.playlists` (ต่อเครื่อง/เบราว์เซอร์)
    ระหว่างเล่นเพลง กดเมนู "คลังเพลง" จะ**ไม่ออกจากหน้า** แต่เปิดคอลัมน์คลังใน sidebar (เลือกเพลย์ลิสต์ได้) จำสถานะ `kara.libcol`

14. **โหมดเต็มจอเมื่อไม่ขยับเมาส์ (theater)** — เพลงกำลังเล่น + ไม่มี mouse/keyboard 5 วิ → `body.theater`: ซ่อน topbar/sidebar/แผง
    ซ่อน cursor วิดีโอ+เนื้อร้องเต็มหน้าต่าง; ขยับเมาส์/กดปุ่ม → กลับทันที (ไม่ทำงานตอน focus อยู่ในช่องพิมพ์)

15. **อุปกรณ์เสียง / Bluetooth (macOS)** — หน้า `#/devices` (เมนู 🔊 เสียง): เลือกลำโพง/ไมค์ = เปลี่ยน **system default**
    ด้วย `SwitchAudioSource` (เว็บวิวเลือกต่อแอปไม่ได้ และ YouTube iframe ก็ตาม system อยู่แล้ว); Bluetooth ที่จับคู่แล้ว
    เชื่อมต่อ/ตัดด้วย `blueutil`; จับคู่ใหม่เปิดหน้า macOS Settings; ต้องการ `brew install switchaudio-osx blueutil`
    และสิทธิ์ Bluetooth/ไมค์ของแอป (`desktop/src-tauri/Info.plist` ใส่ NSMicrophone/NSBluetooth usage description แล้ว)

16. **ช่วยร้อง / แถบโน้ต / คะแนน** — `app/pipeline/melody.py` pYIN บน vocals.wav (hop 10ms, ~45 วิ/เพลง, background)
    → `melody.json`; `static/kara/pitch-worklet.js` (AudioWorklet บนไมค์): YIN ตรวจ pitch ทุก 1024 samples + pitch shifter
    แบบ 2 grain delay-line (~35ms) ดึงเสียงเข้าหา "โน้ตที่นักร้องต้นฉบับร้องอยู่ ณ เวลานั้น" (octave-fold เข้าช่วงเสียงผู้ร้อง,
    clamp ±4 semitone, strength 20–100%, glide) + shift ตามคีย์ที่ตั้ง; main thread ส่ง time/shift ทุก 200ms;
    แถบโน้ตใต้วิดีโอ (canvas: โน้ตต้นฉบับฟ้า, เสียงผู้ร้องเหลือง, เส้นแดง=ตอนนี้) + คะแนน % ตรงโน้ต (±50 cents, นับเฉพาะตอนเล่น);
    สวิตช์ในแผงไมค์: 🎯 ช่วยร้อง on/off, ความแรง, 🎼 แถบโน้ต; `mic.testTone = 440` ก่อนเปิดไมค์ = ทดสอบด้วยเสียงสังเคราะห์
    ข้อจำกัด: หน่วงรวม ~60–90ms ใช้หูฟังดีสุด, ไมค์ Bluetooth หน่วง 0.2–0.4 วิ ไม่เหมาะ

17. **โหมดปาร์ตี้ (รีโมตมือถือ)** — `app/api/party.py` คิวกลางฝั่ง server (persist `party.json`, long-poll `/state?since=`)
    เปิดที่หน้า `#/party` (บังคับ `allow_network=true` ให้ phone เข้าถึงได้) แสดง QR → `http://<LAN-IP>:<port>/remote/`
    หน้า guest `static/remote/` (ไม่ต้องติดตั้ง): ตั้งชื่อ → ค้นหา → ➕ ต่อคิว (server เรียก prepare ให้ทันที) → เห็นคิว/กำลังร้อง
    ลบได้เฉพาะของตัวเอง; host-only (ตรวจจาก client IP = เครื่องนี้): เปิด/ปิด, เลื่อน, ลบทุกเพลง, ล้าง, `/now`, `/shift`
    ฝั่ง host: ขณะปาร์ตี้เปิด `queue` ใน kara.js mirror จาก server (เพิ่ม/ลบ/เลื่อน/ล้าง → API) และหน้าเพลงส่ง `/now`
    ให้เพลงที่กำลังร้องหลุดจากรายการรอ; แสดง "👤 ชื่อ" ข้างเพลงในคิว
    **เนื้อร้องบนมือถือ**: host POST `/pos {t, playing, video_id}` ทุก 1 วิ (ไม่ bump version); guest GET `/pos` ทุก 1 วิ +
    extrapolate, โหลด lyrics ของเพลงผ่าน `/lookup` → `/lyrics/{job}` แล้วแสดงบรรทัดปัจจุบัน/ถัดไปใต้กล่อง "กำลังร้อง"

คีย์ลัด: `Space` เล่น/หยุด · `K` คาราโอเกะ · `←`/`→` ±5 วิ · `[`/`]` คีย์ · `-`/`=` ความเร็ว · `N` เพลงถัดไป · `M` ไมค์

## แอป desktop (Tauri) — macOS

โครงเดิมของ StemDeck: Tauri shell เปิดหน้า setup (`desktop/ui/`) → ดาวน์โหลด **runtime pack** (Python + deps + deno + backend)
ครั้งแรก → หา ffmpeg → ตั้ง torch device → warm-up โมเดล → spawn uvicorn → webview เปลี่ยนไปที่ `http://127.0.0.1:<port>`
(หน้า KARA) ข้อมูลอยู่ที่ `~/Library/Application Support/KARA/` (runtime, ffmpeg, models, logs) งานอยู่ `~/Documents/KARA`

```bash
# ครั้งแรก
brew install deno zstd          # deno ถูก bundle เข้า runtime pack
(cd desktop && npm ci)           # Tauri CLI
rustup target add aarch64-apple-darwin

# 1) runtime pack (ใช้ Python ของ uv = python-build-standalone ไม่ใช่ .venv)
ARCH=arm64 VERSION=0.1.0 RELEASE_BASE_URL=http://127.0.0.1:8799 \
PYTHON_BIN=$HOME/.local/share/uv/python/cpython-3.12-macos-aarch64-none/bin/python3.12 \
scripts/macos/make-runtime-pack.sh
# → .build/KARA-runtime-macOS-arm64.tar.zst + .build/runtime-manifest-arm64.json

# 2) ทดสอบแบบ dev (แอปอ่าน manifest จาก desktop/ui/runtime-manifest.json)
cp .build/runtime-manifest-arm64.json desktop/ui/runtime-manifest.json
(cd .build && python3 -m http.server 8799 --bind 127.0.0.1 &)   # เสิร์ฟ pack ให้แอปโหลด
(cd desktop && CI=true KARA_LICENSE_URL=http://127.0.0.1:8790 npx tauri dev)   # dev: ชี้ไลเซนส์ไป local (default = https://kara-play.com)

# 3) build .app + .dmg จริง (RELEASE_BASE_URL ต้องเป็น URL ที่ลูกค้าโหลดได้ เช่น S3/CDN)
ARCH=arm64 VERSION=0.1.0 scripts/macos/make-app.sh
ARCH=arm64 VERSION=0.1.0 scripts/macos/make-dmg.sh
```

- **แก้โค้ดแล้วแอปไม่เปลี่ยน?** แอปรันจากสำเนาใน runtime pack ไม่ใช่โปรเจกต์ → `scripts/macos/sync-runtime.sh`
  (rsync `app/` + `static/` เข้า `~/Library/Application Support/KARA/runtime/backend`) แล้วเปิดแอปใหม่; release จริงต้อง build pack ใหม่ + bump VERSION
- Rebrand แล้ว: `tauri.conf.json` (productName KARA, identifier `app.kara.desktop`), ไอคอน `desktop/src-tauri/icons/` (ต้นฉบับ
  สร้างด้วย Pillow → `npx tauri icon`), `main.rs` ชื่อ/โฟลเดอร์ข้อมูล, สคริปต์ `scripts/macos/*`, ข้อความหน้า setup
- **deno**: `app/core/config.py: deno_executable()` หา `STEMDECK_DENO` → `runtime/deno/deno` → PATH แล้วส่ง
  `js_runtimes` + `remote_components=["ejs:github"]` ให้ yt-dlp ทุกจุด (ไม่งั้น signature/n-challenge แก้ไม่ได้ format หาย)
  `/api/health` รายงาน `js_runtime`
- ค่า `versionMismatch` ใน setup.js: ถ้า manifest มี version ที่ต่างจาก runtime ที่ติดตั้ง จะบังคับโหลด pack ใหม่ —
  dev บน .venv จึงต้องมี pack เสมอ (หรือแก้ manifest ให้ไม่มี version)
- ยังไม่ทำ: Windows portable (`scripts/windows/make-portable.ps1`), code signing/notarize, auto-update

## ไลเซนส์ (เซิร์ฟเวอร์อยู่ที่ `~/Projects/KARA-web`, PHP 8 + MySQL)

- โมเดล: **1 คีย์ = 1 ที่นั่งที่ใช้งานอยู่** — activate ที่เครื่องใหม่ = ย้ายที่นั่ง เครื่องเก่าโดนปฏิเสธตอน heartbeat ถัดไป
  (token อายุ 48 ชม. ต่ออายุทุก 12 ชม., ออฟไลน์ผ่อนผัน 7 วัน, ย้ายได้ 3 ครั้ง/30 วัน) แพลน m3/m6/m12/life นับวันจาก activate ครั้งแรก
- token = JSON เซ็น **Ed25519** (PHP sodium) → แอปตรวจ offline ด้วย public key ใน `app/core/license.py`
  (`app/core/ed25519.py` = verify แบบ pure Python ไม่พึ่ง lib) `KARA_LICENSE_URL` ชี้เซิร์ฟเวอร์ (default 127.0.0.1:8790)
- จุดบังคับใช้: `POST /api/kara/prepare` → 402 `{code: license_required}` เมื่อไม่มีไลเซนส์และ trial (3 เพลง/เครื่อง นับทั้ง
  local และ server) หมด; ดู/ค้น YouTube ได้เสมอ
- UI: เมนู 🔑 (แสดง "ทดลองใช้ เหลือ N" / แพลน / วันหมดอายุ), หน้า `#/license` ใส่คีย์ / ย้ายกลับมาเครื่องนี้ / ปลดคีย์;
  toast พาไปหน้าไลเซนส์เมื่อโดน 402
- แอดมินออกคีย์: `KARA-web/admin/index.php` (รหัสใน config.php) — เทสต์ local: `php -S 127.0.0.1:8790 -t ~/Projects/KARA-web`
- ยังไม่ทำ: sales page + สั่งซื้อ/สลิป/อีเมล, หน้าบัญชีลูกค้า, ช่องทางอัปเดตผ่านเซิร์ฟเวอร์

## กับดักที่เจอแล้ว

- pipeline ทำทีละ job: job ที่ค้าง (เช่น Live stream) = ทุกเพลงหลังจากนั้นรอคิวตลอด → ต้องกันที่ทางเข้า (ทำแล้ว 3 ชั้น: UI / `/prepare` ด้วย duration / `download.py`)
- restart ระหว่างมี job ค้าง 2 ครั้ง → StemDeck ตีเป็น "Interrupted" (`_MAX_RESUME_ATTEMPTS`); KARA แสดงเป็น error และ `/prepare` จะสร้าง job ใหม่ทับ; เพลงในคิวถูก re-prepare อัตโนมัติตอนเปิดแอป

## ผลวัดจริง (M4 Max, เพลง 4 นาที)

| ขั้น | เวลา |
|---|---|
| download | 7 วิ |
| separate (Demucs/MPS) | 34 วิ (+5 วิ โหลดโมเดลครั้งแรกของ session) |
| analyze (ตัดออกแล้ว) | ~~52 วิ~~ |
| คุณภาพ | corr(vocals, music) = 0.03 — แยกขาดดี |

## สิ่งที่ต้องทำต่อ (ก่อนขายเป็นแอป)

- [ ] **Bundle JS runtime (deno) ไปกับแอป** — yt-dlp เตือนว่า YouTube ต้องใช้ JS runtime แล้ว (deprecated ถ้าไม่มี) ดู https://github.com/yt-dlp/yt-dlp/wiki/EJS
- [x] auto-update yt-dlp (23 ส.ค. 2026): `app/core/updater.py` เช็ค PyPI ทุก 7 วันตอน backend start + ปุ่มในหน้า 🔑
  (`/api/kara/license/maintenance[/update]`) ติดตั้งลง runtime ที่รันอยู่ มีผลหลังเปิดแอปใหม่; error จาก YouTube-side
  (`_attach_youtube_hint` ใน download.py) ขึ้นข้อความชี้ไปปุ่มอัปเดต; solver EJS โหลดเองจาก GitHub อยู่แล้ว
- [ ] fallback cookies จาก browser (กรณี bot check)
- [ ] Tauri build (`desktop/`) — เปลี่ยนชื่อ/ไอคอน/หน้า setup เป็น KARA
- [ ] ระบบ license key + ผูกเครื่อง
- [x] ปรับคีย์/เทมโป้, ไมค์ + เอคโค่, คิวเพลง (22 ส.ค. 2026 — ไมค์ยังไม่ได้ทดสอบด้วยไมค์จริง)
- [x] เนื้อร้อง เฟส 1 (LRCLIB + auto offset) 22 ส.ค. 2026 — เฟส 2 Whisper fallback ยังไม่ทำ
- [ ] ลิขสิทธิ์เนื้อเพลง: ตอนขายจริงควรเปลี่ยนแหล่งเป็น Musixmatch/LyricFind (โครงสร้าง lyrics.json รองรับอยู่แล้ว)
- [ ] Code signing (Windows cert + Apple notarize)
