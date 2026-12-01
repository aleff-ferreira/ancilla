#!/usr/bin/env python3
"""Stage model profiles and user units without touching running services."""

import argparse
import json
import re
import shutil
from pathlib import Path


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--model-root", required=True, type=Path)
    cli.add_argument("--library-dir", required=True, type=Path)
    cli.add_argument("--output", required=True, type=Path)
    args = cli.parse_args()
    values = {"@MODEL_ROOT@": args.model_root, "@LIBRARY_DIR@": args.library_dir}
    for key, path in values.items():
        if not path.is_absolute() or not re.fullmatch(r"[/\w.+-]+", str(path)):
            cli.error(f"{key} requires an absolute Linux path without whitespace or unit specifiers.")
    if args.output.exists() and any(args.output.iterdir()):
        cli.error("Choose an empty staging directory.")
    here = Path(__file__).resolve().parent
    inputs = {}
    for template in sorted(here.glob("*.in")):
        rendered = template.read_text()
        for marker, path in values.items():
            rendered = rendered.replace(marker, str(path))
        inputs[template.stem] = rendered
    for model, profile in json.loads(inputs["profiles.json"])["models"].items():
        for key in ("weights", "binary"):
            if not Path(profile[key]).is_file():
                cli.error(f"{model} {key} is missing at {profile[key]}")
    router = here / "local-model-service.py"
    if not router.is_file():
        router = here.parent / router.name
    args.output.mkdir(parents=True, exist_ok=True)
    for name, rendered in inputs.items():
        (args.output / name).write_text(rendered)
    shutil.copy2(router, args.output / router.name)


if __name__ == "__main__":
    main()
