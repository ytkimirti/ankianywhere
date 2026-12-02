#!/bin/bash
# Installs the MCP function's Python libraries into <site>/api/_vendor, for
# Vercel's Python 3.12 runtime on x86_64 Linux. The site (web/build) has no
# requirements.txt, so Vercel installs nothing itself.
#
# Anki's wheel is tagged manylinux_2_35, newer than the runtime's glibc 2.34,
# but its native library needs only GLIBC_2.34 symbols, so the tag is forced.
# Only writes inside <site>/api/_vendor; safe to rerun.
set -euo pipefail
site=${1:?usage: vendor-mcp.sh <site dir, e.g. web/build>}
anki_version=26.9.4
dest="$site/api/_vendor"
rm -rf "$dest"
# --target leaves the system Python alone, so its PEP 668 guard does not apply
PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install --quiet --disable-pip-version-check \
    --target "$dest" \
    --platform manylinux_2_35_x86_64 --platform manylinux_2_34_x86_64 --platform manylinux_2_28_x86_64 \
    --platform manylinux_2_17_x86_64 --platform manylinux2014_x86_64 --python-version 3.12 --implementation cp --only-binary=:all: \
    "anki==$anki_version" "cryptography>=44,<47"
# compiled caches and metadata only weigh down the function
find "$dest" -name __pycache__ -type d -prune -exec rm -rf {} +
rm -rf "$dest"/bin
echo "3.12" > "$site/.python-version"
echo "vendored MCP libraries into $dest ($(du -sh "$dest" | cut -f1))"
