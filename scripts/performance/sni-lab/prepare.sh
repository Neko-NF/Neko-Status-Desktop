#!/usr/bin/env bash
# Prepare in the disposable runner directory. No package installation,
# services, global configuration changes or privileged helpers.
set -euo pipefail
umask 077
test "$(id -u)" != 0
test "$(uname -m)" = x86_64
grep -qx 'VERSION_CODENAME=jammy' /etc/os-release
for cmd in ip hostname unshare setpriv Xvfb dbus-daemon dpkg-deb; do
  command -v "$cmd" >/dev/null
done
# Refuse a runner which cannot provide unprivileged network isolation.
unshare --user --map-current-user --net -- true
lab="${RUNNER_TEMP:?}/neko-lab"
mkdir -m 700 "$lab"
mkdir -p "$lab"/{apt/lists/partial,apt/cache/archives/partial,apt/log,kit}
(
  cd "$lab/apt"
  cat >sources.list <<'LIST'
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu jammy main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu jammy-updates main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://security.ubuntu.com/ubuntu jammy-security main universe
LIST
  export APT_CONFIG="$PWD/isolated.conf"
  cat >"$APT_CONFIG" <<CONF
Dir::Etc::parts "-";
Dir::Etc::main "-";
Dir::Etc::sourcelist "$PWD/sources.list";
Dir::Etc::sourceparts "-";
Dir::State::lists "$PWD/lists/";
Dir::State::extended_states "$PWD/extended_states";
Dir::Cache "$PWD/cache/";
Dir::Log "$PWD/log/";
Acquire::Languages "none";
Acquire::Retries "3";
CONF
  apt-get -q -o APT::Update::Error-Mode=any update
  apt-get -q download bubblewrap xauth x11-utils libxtst6 libxkbcommon-x11-0 libxcb-xkb1 \
    libxmuu1 libxv1 libxxf86dga1 libxxf86vm1 libxinerama1 fonts-noto-cjk \
    python3-gi gir1.2-glib-2.0 libgirepository-1.0-1
  for package in *.deb; do
    dpkg-deb --extract "$package" "$lab/kit"
    dpkg-deb --show "$package"
  done
  sha256sum -- *.deb > "$lab/packages.sha256"
)
kit="$lab/kit"
install -Dm755 "$kit/usr/bin/bwrap" "$lab/bin/bwrap"
# Do not benchmark a missing-glyph fallback on runners without Chinese fonts.
test -f "$kit/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
cat > "$kit/fonts.conf" <<'FONT'
<fontconfig>
  <include>/etc/fonts/fonts.conf</include>
  <dir>/tools/fonts</dir>
</fontconfig>
FONT
# Check both nested namespaces, capability dropping and the same UID mapping
# as the lab before spending time building either candidate.
env -i PATH=/usr/bin:/usr/sbin LANG=C.UTF-8 HOME=/tmp "$lab/bin/bwrap" \
  --die-with-parent --unshare-all --new-session --hostname neko-panel \
  --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --ro-bind /usr /usr \
  --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --chdir /tmp -- unshare --user --map-current-user --keep-caps --net --ipc --uts \
  --pid --fork --mount-proc --kill-child=SIGTERM -- sh -ec '
    ip link set lo up
    hostname neko-bench
    exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status
  '
# The runner's own account and session are never mounted in the lab.
echo "$lab/bin" >> "$GITHUB_PATH"
GI_TYPELIB_PATH="$kit/usr/lib/x86_64-linux-gnu/girepository-1.0" \
LD_LIBRARY_PATH="$kit/usr/lib/x86_64-linux-gnu" \
  /usr/bin/python3 -IB -c '
import runpy, sys
sys.path.insert(0, sys.argv.pop(1))
runpy.run_path(sys.argv.pop(1), run_name="__main__")
' "$kit/usr/lib/python3/dist-packages" scripts/performance/sni/test_sni.py -v
/usr/bin/python3 -IB scripts/performance/sni-lab/test_lab.py -v
