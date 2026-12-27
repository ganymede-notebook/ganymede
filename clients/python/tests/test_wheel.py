"""The apps' wheel of this package against hatchling's (#1096).

The web build has no Python, so apps/web/scripts/python-client-wheel.ts
writes the wheel the apps bundle. CI builds hatchling's and names it in
GANYMEDE_HATCH_WHEEL; this builds the apps' one with Node and compares.
"""

import os
import subprocess
import zipfile
from email.parser import Parser
from pathlib import Path

import pytest

ROOT = Path(__file__).parents[3]
FIELDS = (
    "Name",
    "Version",
    "Requires-Python",
    "Requires-Dist",
    "License-Expression",
    "License-File",
)


def _headers(wheel: zipfile.ZipFile, file: str, names: tuple[str, ...]) -> dict[str, list[str]]:
    path = next(n for n in wheel.namelist() if n.endswith(f".dist-info/{file}"))
    message = Parser().parsestr(wheel.read(path).decode("utf-8"))
    return {name: message.get_all(name, []) for name in names}


@pytest.mark.skipif(
    "GANYMEDE_HATCH_WHEEL" not in os.environ,
    reason="set GANYMEDE_HATCH_WHEEL to a wheel hatchling built (needs Node)",
)
def test_the_apps_wheel_matches_hatchlings(tmp_path):
    script = ROOT / "apps" / "web" / "scripts" / "python-client-wheel.ts"
    subprocess.run(["node", str(script), str(tmp_path)], check=True)
    (built,) = tmp_path.glob("*.whl")
    with zipfile.ZipFile(os.environ["GANYMEDE_HATCH_WHEEL"]) as hatch, zipfile.ZipFile(built) as app:
        assert app.testzip() is None
        assert sorted(app.namelist()) == sorted(hatch.namelist())
        for name in hatch.namelist():
            if name.startswith("ganymede/"):
                assert app.read(name) == hatch.read(name), name
        assert _headers(app, "METADATA", FIELDS) == _headers(hatch, "METADATA", FIELDS)
        tags = ("Root-Is-Purelib", "Tag")
        assert _headers(app, "WHEEL", tags) == _headers(hatch, "WHEEL", tags)
