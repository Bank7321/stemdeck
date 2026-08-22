# KARA — ร้องคาราโอเกะจาก YouTube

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
    *เฟส 2 (ยังไม่ทำ):* Whisper ไทยถอดจาก vocals.wav; ไฮไลต์คำต่อคำ

13. **คลังเพลง + เพลย์ลิสต์** — หน้า `#/library` มี rail ซ้าย (ทุกเพลง / เพลย์ลิสต์ / สร้างใหม่) รายการแถวละเพลง
    ปุ่ม ▶ เล่นเลย · ➕ คิว · 📂 เพิ่มลงเพลย์ลิสต์ · － เอาออกจากเพลย์ลิสต์ · 🗑 ลบออกจากคลัง (DELETE /api/jobs)
    "เล่นทั้งหมด/เข้าคิวทั้งหมด" ต่อเพลย์ลิสต์; เพลย์ลิสต์เก็บใน localStorage `kara.playlists` (ต่อเครื่อง/เบราว์เซอร์)
    ระหว่างเล่นเพลง กดเมนู "คลังเพลง" จะ**ไม่ออกจากหน้า** แต่เปิดคอลัมน์คลังใน sidebar (เลือกเพลย์ลิสต์ได้) จำสถานะ `kara.libcol`

คีย์ลัด: `Space` เล่น/หยุด · `K` คาราโอเกะ · `←`/`→` ±5 วิ · `[`/`]` คีย์ · `-`/`=` ความเร็ว · `N` เพลงถัดไป · `M` ไมค์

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
- [ ] auto-update yt-dlp แยกจากตัวแอป + fallback cookie จาก browser ของผู้ใช้
- [ ] Tauri build (`desktop/`) — เปลี่ยนชื่อ/ไอคอน/หน้า setup เป็น KARA
- [ ] ระบบ license key + ผูกเครื่อง
- [x] ปรับคีย์/เทมโป้, ไมค์ + เอคโค่, คิวเพลง (22 ส.ค. 2026 — ไมค์ยังไม่ได้ทดสอบด้วยไมค์จริง)
- [x] เนื้อร้อง เฟส 1 (LRCLIB + auto offset) 22 ส.ค. 2026 — เฟส 2 Whisper fallback ยังไม่ทำ
- [ ] ลิขสิทธิ์เนื้อเพลง: ตอนขายจริงควรเปลี่ยนแหล่งเป็น Musixmatch/LyricFind (โครงสร้าง lyrics.json รองรับอยู่แล้ว)
- [ ] Code signing (Windows cert + Apple notarize)
