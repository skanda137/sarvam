#!/usr/bin/env python3
"""Turns two real family recordings into the guided demo that judges open.

1. Put the voice notes in recordings/ (git ignores that folder).
2. Write recordings/demo.json:

   {
     "everyone_agreed_to_be_public": true,
     "stories": [
       {"file": "nani.ogg", "speaker": "Nani", "number": 84},
       {"file": "papa.ogg", "speaker": "Papa", "number": 22,
        "reply": {"file": "rohan.m4a", "speaker": "Rohan"}}
     ]
   }

3. SARVAM_API_KEY=... python3 make_demo.py

It writes public/demo/, which goes in the public repo. Fix a wrong subtitle by editing public/demo/demo.json.

    python3 make_demo.py --check      fail if the demo is missing or incomplete
"""

import json
import os
import pathlib
import random
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import uuid

ROOT = pathlib.Path(__file__).parent
SOURCE = ROOT / "recordings"
OUTPUT = ROOT / "public" / "demo"
LANGUAGES = ["en", "hi", "kn"]
MAX_SECONDS = 20
CALLS = 14
STORY_POSITIONS = [2, 8]  # The third and ninth calls
FIRST_FIVE_BY = 7
TOP_LINE_BY = 12
RIVAL_CLAIMS_AT = 10


def request(what: str, path: str, body: bytes, content_type: str) -> dict:
    call = urllib.request.Request(
        "https://api.sarvam.ai" + path,
        data=body,
        headers={"api-subscription-key": os.environ["SARVAM_API_KEY"], "Content-Type": content_type},
    )
    try:
        with urllib.request.urlopen(call, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        sys.exit(f"{what} failed: {error.code} {error.read().decode()[:300]}")


def transcribe(wav: bytes) -> tuple[str, str]:
    boundary = uuid.uuid4().hex
    fields = "".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'
        for name, value in (("model", "saaras:v4"), ("mode", "transcribe"))
    )
    head = f'{fields}--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n'
    result = request("Transcription", "/speech-to-text", head.encode() + wav + f"\r\n--{boundary}--\r\n".encode(), f"multipart/form-data; boundary={boundary}")
    if not result["transcript"].strip() or not result["language_code"]:
        sys.exit("Saaras heard no words in one of the recordings. Use a clearer one.")
    return result["transcript"].strip(), result["language_code"]


def subtitles(text: str, spoken: str) -> dict[str, str]:
    subs = {}
    for language in LANGUAGES:
        target = f"{language}-IN"
        if target == spoken:
            subs[language] = text
            continue
        body = {"input": text, "source_language_code": spoken, "target_language_code": target, "model": "mayura:v1", "mode": "modern-colloquial"}
        subs[language] = request("Translation", "/translate", json.dumps(body).encode(), "application/json")["translated_text"]
    return subs


def make_clip(entry: dict, clip_id: str) -> dict:
    source = SOURCE / entry["file"]
    if not source.is_file():
        sys.exit(f"{source} does not exist")
    quiet = ["ffmpeg", "-y", "-loglevel", "error", "-i", str(source), "-ac", "1"]
    mp3 = OUTPUT / f"{clip_id}.mp3"
    subprocess.run([*quiet, "-af", "loudnorm=I=-16:TP=-1.5", "-ar", "24000", "-b:a", "64k", str(mp3)], check=True)
    wav = subprocess.run([*quiet, "-ar", "16000", "-f", "wav", "-"], check=True, capture_output=True).stdout
    seconds = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(mp3)], check=True, capture_output=True, text=True).stdout)
    if seconds > MAX_SECONDS:
        sys.exit(f"{entry['file']} is {seconds:.0f} seconds long. Keep demo recordings under {MAX_SECONDS}.")
    text, spoken = transcribe(wav)
    clip = {"id": clip_id, "speaker": entry["speaker"], "seconds": round(seconds, 1), "subs": subtitles(text, spoken)}
    print(f"\n{entry['speaker']} ({spoken}, {seconds:.0f}s)")
    for language, line in clip["subs"].items():
        print(f"  {language}: {line}")
    return clip


def make_ticket(rng: random.Random) -> list[list[int]]:
    while True:
        rows = [set(rng.sample(range(9), 5)) for _ in range(3)]
        if all(any(column in row for row in rows) for column in range(9)):
            break
    ticket = [[0] * 9 for _ in range(3)]
    for column in range(9):
        low, high = (1, 9) if column == 0 else (80, 90) if column == 8 else (column * 10, column * 10 + 9)
        used = [row for row in range(3) if column in rows[row]]
        for row, number in zip(used, sorted(rng.sample(range(low, high + 1), len(used)))):
            ticket[row][column] = number
    return ticket


def plan_game(numbers: list[int]) -> tuple[list[list[int]], list[int]]:
    """A valid ticket and a fixed order: both stories, then first five by call 7 and the top line by call 12."""
    rng = random.Random(2026)
    while True:
        ticket = make_ticket(rng)
        top = [n for n in ticket[0] if n]
        others = [n for row in ticket[1:] for n in row if n]
        if numbers[0] not in top or numbers[1] in others:
            continue
        off_ticket = [n for n in range(1, 91) if n not in top + others + numbers]
        wanted = [n for n in top if n not in numbers] + rng.sample(others, 3) + rng.sample(off_ticket, 9)
        pool = wanted[: CALLS - len(numbers)]
        rng.shuffle(pool)
        order = pool
        for position, number in zip(STORY_POSITIONS, numbers):
            order.insert(position, number)
        on_ticket = [i for i, n in enumerate(order) if n in top + others]
        if on_ticket[4] < FIRST_FIVE_BY and max(order.index(n) for n in top) < TOP_LINE_BY:
            return ticket, order


def check() -> None:
    script = OUTPUT / "demo.json"
    if not script.is_file():
        sys.exit("The judge's demo is missing. Read the top of make_demo.py.")
    stories = json.loads(script.read_text("utf-8"))["stories"]
    clips = [clip for story in stories for clip in (story, story.get("reply")) if clip]
    missing = [clip["id"] for clip in clips if not (OUTPUT / f"{clip['id']}.mp3").is_file()]
    if missing:
        sys.exit(f"Demo recordings are missing: {', '.join(missing)}")
    print("The judge's demo is in place.")


def main() -> None:
    # Windows consoles default to cp1252 and would crash on the first Hindi or Kannada subtitle, after paying Sarvam.
    sys.stdout.reconfigure(encoding="utf-8")
    if sys.argv[1:] == ["--check"]:
        return check()
    if sys.argv[1:]:
        sys.exit(__doc__)
    if not os.environ.get("SARVAM_API_KEY"):
        sys.exit("Set SARVAM_API_KEY first.")
    if not shutil.which("ffmpeg"):
        sys.exit("Install ffmpeg first. On a Mac: brew install ffmpeg")
    plan_file = SOURCE / "demo.json"
    if not plan_file.is_file():
        sys.exit(__doc__)
    plan = json.loads(plan_file.read_text("utf-8"))
    if plan.get("everyone_agreed_to_be_public") is not True:
        sys.exit("The demo is public. Ask each person first, then set everyone_agreed_to_be_public to true.")
    entries = plan["stories"]
    numbers = [entry["number"] for entry in entries]
    if len(numbers) != 2 or len(set(numbers)) != 2 or not all(1 <= n <= 90 for n in numbers):
        sys.exit("The demo needs exactly two stories, with two different numbers from 1 to 90.")

    shutil.rmtree(OUTPUT, ignore_errors=True)
    OUTPUT.mkdir(parents=True)
    stories = []
    for i, entry in enumerate(entries, 1):
        story = {**make_clip(entry, f"story-{i}"), "number": entry["number"]}
        if "reply" in entry:
            story["reply"] = make_clip(entry["reply"], f"reply-{i}")
        stories.append(story)

    ticket, order = plan_game(numbers)
    speakers = [clip["speaker"] for story in stories for clip in (story, story.get("reply")) if clip]
    script = {"players": list(dict.fromkeys(speakers)), "ticket": ticket, "order": order, "rivalClaimsAt": RIVAL_CLAIMS_AT, "stories": stories}
    (OUTPUT / "demo.json").write_text(json.dumps(script, ensure_ascii=False, indent=1), "utf-8")
    print("\nSaved. Read every subtitle above with someone fluent, then open /try.")


if __name__ == "__main__":
    main()
