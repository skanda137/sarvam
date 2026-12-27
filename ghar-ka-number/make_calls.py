#!/usr/bin/env python3
"""Makes the host's voice clips once, in advance: 90 numbers in each language.

    python3 make_calls.py            make every missing clip
    python3 make_calls.py --try      make number 84 in each language, to hear the voice
    python3 make_calls.py --check                       fail if any clip is missing

The key is read from .dev.vars, which git ignores.
Finished clips are never made or paid for twice. The first failure stops the run; run it again to carry on.
"""

import base64
import json
import pathlib
import sys
import time
import urllib.error
import urllib.request

# Windows consoles cannot print Indian scripts without this.
sys.stdout.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).parent
LANGUAGES = sorted(path.stem for path in (ROOT / "calls").glob("*.json"))
MODEL = "bulbul:v4-flash"
SPEAKER = "shubh_enhi_ads"  # One host for every language. Change it after listening to --try.
RUPEES_PER_1000_CHARACTERS = 2.0  # Pay-as-you-go price on docs.sarvam.ai, 24 Dec 2026
SECONDS_BETWEEN_REQUESTS = 1.1


def clip_path(language: str, number: int) -> pathlib.Path:
    return ROOT / "public" / "calls" / language / f"{number}.mp3"


def load_lines(language: str) -> dict[int, str]:
    lines = {int(k): v for k, v in json.loads((ROOT / "calls" / f"{language}.json").read_text("utf-8")).items()}
    if sorted(lines) != list(range(1, 91)):
        sys.exit(f"calls/{language}.json must hold every number from 1 to 90")
    return lines


def read_key() -> str:
    file = ROOT / ".dev.vars"
    for line in file.read_text("utf-8").splitlines() if file.is_file() else []:
        if line.startswith("SARVAM_API_KEY=") and line.split("=", 1)[1].strip():
            return line.split("=", 1)[1].strip().strip('"')
    sys.exit("Put SARVAM_API_KEY=your-key in .dev.vars first.")


def post(key: str, path: str, body: dict) -> dict:
    request = urllib.request.Request(
        "https://api.sarvam.ai" + path,
        data=json.dumps(body).encode(),
        headers={"api-subscription-key": key, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        sys.exit(f"Sarvam refused {path}: {error.code} {error.read().decode()[:300]}\nRun this again to carry on.")


def speak(key: str, language: str, text: str) -> bytes:
    body = {"text": text, "language_code": f"{language}-IN", "model": MODEL, "speaker": SPEAKER, "output_audio_codec": "mp3"}
    return base64.b64decode(post(key, "/text-to-speech", body)["audios"][0])


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode not in ("", "--try", "--check"):
        sys.exit(__doc__)
    numbers = [84] if mode == "--try" else range(1, 91)
    wanted = [(lang, n, load_lines(lang)[n]) for lang in LANGUAGES for n in numbers]
    missing = [item for item in wanted if not clip_path(item[0], item[1]).exists()]

    if mode == "--check":
        if missing:
            sys.exit(f"{len(missing)} of {len(wanted)} host clips are missing. Run make_calls.py first.")
        print(f"All {len(wanted)} host clips are in place.")
        return

    key = read_key()
    characters = sum(len(text) for _, _, text in missing)
    print(f"{len(missing)} clips to make, about Rs {characters / 1000 * RUPEES_PER_1000_CHARACTERS:.0f}")
    for i, (language, number, text) in enumerate(missing, 1):
        audio = speak(key, language, text)
        path = clip_path(language, number)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(audio)
        print(f"{i}/{len(missing)}  {language} {number}")
        time.sleep(SECONDS_BETWEEN_REQUESTS)


if __name__ == "__main__":
    main()
