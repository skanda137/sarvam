#!/usr/bin/env python3
"""Adds eight more languages with Sarvam Translate: the host's lines and the words on screen.

    python3 make_languages.py            then run make_calls.py for the voices

A language appears in the game only once its words exist. The numbers stay as digits, so no translation can change them.
Edit calls/<language>.json or public/more-strings.js by hand to fix a line; finished languages are never made again.
"""

import json
import re
import sys
import time

from make_calls import ROOT, post, read_key

LANGUAGES = ["ta", "te", "ml", "mr", "bn", "gu", "pa", "od"]
OUTPUT = ROOT / "public" / "more-strings.js"
PREFIX = "// Made by make_languages.py. Safe to edit by hand.\nexport const MORE_STRINGS = "


def translate(key: str, text: str, language: str) -> str:
    body = {"input": text, "source_language_code": "en-IN", "target_language_code": f"{language}-IN", "model": "mayura:v1", "mode": "modern-colloquial"}
    result = post(key, "/translate", body)["translated_text"].strip()
    time.sleep(0.6)
    return result


def main() -> None:
    key = read_key()
    source = (ROOT / "public" / "strings.js").read_text("utf-8")
    block = source[source.index("  en: {") : source.index("  hi: {")]
    english = dict(re.findall(r'^    (\w+): "(.*)",$', block, re.M))
    lines = json.loads((ROOT / "calls" / "en.json").read_text("utf-8"))
    done = json.loads(OUTPUT.read_text("utf-8").removeprefix(PREFIX).rstrip().rstrip(";"))
    to_fix = []

    for language in LANGUAGES:
        calls = ROOT / "calls" / f"{language}.json"
        if language in done and calls.exists():
            print(f"{language}: already done")
            continue
        words = {}
        for name, text in english.items():
            words[name] = translate(key, text, language)
            if sorted(re.findall(r"\{\w+\}", text)) != sorted(re.findall(r"\{\w+\}", words[name])):
                words[name] = text  # A lost {name} would break the screen. Listed below, never hidden.
                to_fix.append(f"{language}.{name}: {text}")
        host = {n: f"{n}! {translate(key, line.split('! ', 1)[1], language)}" for n, line in lines.items()}
        calls.write_text(json.dumps(host, ensure_ascii=False, indent=1), "utf-8")
        done[language] = words
        OUTPUT.write_text(PREFIX + json.dumps(done, ensure_ascii=False, indent=1) + ";\n", "utf-8")
        print(f"{language}: done. 84 is now: {host['84']}")

    if to_fix:
        print("\nStill in English. Translate these by hand in public/more-strings.js:\n  " + "\n  ".join(to_fix))


if __name__ == "__main__":
    main()
