#!/bin/sh
# Install Ganymede from a GitHub release on Linux or macOS, then, when
# Node 22.18+ is present, cdp-kernel for TypeScript notebooks.
#
#   curl -fsSL https://ganymede-notebook.com/install.sh | sh
#   curl -fsSL https://ganymede-notebook.com/install.sh | sh -s -- --version 0.1.0 --no-kernel
#   curl -fsSL https://ganymede-notebook.com/install.sh | sh -s -- --main
#
# The steps are the ones on https://ganymede-notebook.com/docs/install.
# Everything runs inside main(), so a download cut short runs nothing.

set -eu

REPO=https://github.com/ganymede-notebook/ganymede
# Where releases are downloaded from; the CI test points it at a local
# directory (file://...).
BASE=${GANYMEDE_DOWNLOAD_BASE:-$REPO/releases/download}

say() { printf '%s\n' "$*"; }
err() {
	printf 'install.sh: %s\n' "$*" >&2
	exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }

usage() {
	cat <<EOF
Install Ganymede from a GitHub release.

Usage: install.sh [options]

  --version X.Y.Z   Install this release instead of the latest.
  --main            Install the latest build of main instead of a release.
  --bin-dir DIR     Where to put the binary (default: ~/.local/bin).
  --no-kernel       Skip installing cdp-kernel.
  --runtime NAME    cdp-kernel target runtime: node (default), deno, bun,
                    or workerd.
  -h, --help        Show this help.
EOF
}

fetch() { # url dest
	if has curl; then
		curl -fsSL -o "$2" "$1"
	elif has wget; then
		wget -qO "$2" "$1"
	else
		err "needs curl or wget"
	fi
}

latest_version() {
	# /releases/latest redirects to /releases/tag/vX.Y.Z; with no release
	# yet it redirects to /releases.
	if has curl; then
		url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$REPO/releases/latest")
	else
		url=$(wget -S --spider "$REPO/releases/latest" 2>&1 | sed -n 's/^ *[Ll]ocation: *//p' | tail -n 1)
	fi
	case $url in
	*/tag/v*) printf '%s\n' "${url##*/tag/v}" | tr -d '\r' ;;
	*) err "no Ganymede release is published yet. Install from source instead:
  cargo install --git $REPO ganymede-cli" ;;
	esac
}

# The Linux builds link glibc 2.35 (ubuntu-22.04). On musl or an older
# glibc they fail with a bare "not found", so refuse up front.
check_libc() {
	from_source="Install from source instead:
  cargo install --git $REPO ganymede-cli"
	if glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null); then
		v=${glibc#glibc }
		g_major=${v%%.*}
		g_minor=${v#*.}
		g_minor=${g_minor%%.*}
		case $g_major$g_minor in
		*[!0-9]* | '') return 0 ;; # unparsable; let it try
		esac
		if [ "$g_major" -lt 2 ] || { [ "$g_major" -eq 2 ] && [ "$g_minor" -lt 35 ]; }; then
			err "the prebuilt binary needs glibc 2.35 or newer; this system has $v. $from_source"
		fi
	elif (ldd --version 2>&1 || true) | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; then
		err "this system uses musl libc (Alpine or similar); the prebuilt binary needs glibc 2.35 or newer. $from_source"
	fi
}

target() {
	case "$(uname -s)-$(uname -m)" in
	Linux-x86_64 | Linux-amd64) check_libc && echo x86_64-unknown-linux-gnu ;;
	Linux-aarch64 | Linux-arm64) check_libc && echo aarch64-unknown-linux-gnu ;;
	Darwin-arm64 | Darwin-aarch64) echo aarch64-apple-darwin ;;
	Darwin-x86_64)
		# Rosetta reports x86_64 under a translated shell; the native
		# binary is the better pick.
		if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
			echo aarch64-apple-darwin
		else
			echo x86_64-apple-darwin
		fi
		;;
	*) err "no prebuilt binary for $(uname -sm). Install from source:
  cargo install --git $REPO ganymede-cli" ;;
	esac
}

verify() { # file.sha256, run in its directory
	if has sha256sum; then
		sha256sum -c "$1" >/dev/null
	elif has shasum; then
		shasum -a 256 -c "$1" >/dev/null
	else
		err "needs sha256sum or shasum to check the download"
	fi
}

# Through 0.20.1 the kernel's package was @tlockney/cdp-kernel. npm won't
# replace its cdp-kernel command with the new package's (EEXIST), so the
# old package has to be removed first.
has_old_kernel() {
	has npm && npm ls -g @tlockney/cdp-kernel >/dev/null 2>&1
}

other_runtimes() {
	say "If you use other runtimes too, afterwards run cdp-kernel install --runtime NAME"
	say "again for each."
}

# The commands that install cdp-kernel by hand, one per line.
kernel_commands() { # runtime
	old=
	if has_old_kernel; then
		old=1
		say "  npm uninstall -g @tlockney/cdp-kernel"
	fi
	say "  npm install -g @ganymede-notebook/cdp-kernel"
	say "  cdp-kernel install --runtime $1"
	if [ -n "$old" ]; then other_runtimes; fi
}

install_kernel() { # runtime
	if ! has node || ! has npm; then
		say ""
		say "Node.js not found, so cdp-kernel was not installed. For TypeScript"
		say "notebooks, install Node 22.18 or later, then run:"
		kernel_commands "$1"
		return 0
	fi
	# cdp-kernel's own floor, the "engines" in its package.json: 22.18.
	node_version=$(node -p 'process.versions.node' 2>/dev/null || echo 0.0)
	major=${node_version%%.*}
	minor=${node_version#*.}
	minor=${minor%%.*}
	case $major in '' | *[!0-9]*) major=0 ;; esac
	case $minor in '' | *[!0-9]*) minor=0 ;; esac
	if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 18 ]; }; then
		say ""
		say "cdp-kernel needs Node 22.18 or later; found $(node --version). After"
		say "upgrading Node, run:"
		kernel_commands "$1"
		return 0
	fi
	say "Installing cdp-kernel with npm"
	if has_old_kernel; then
		# Install the new package in a scratch directory first: that shows
		# npm can fetch it, and leaves it in npm's cache, before the old
		# one goes.
		if ! npm install -g --prefix "$tmp/npm" @ganymede-notebook/cdp-kernel >/dev/null; then
			say ""
			say "npm couldn't fetch @ganymede-notebook/cdp-kernel (see above), so the"
			say "installed @tlockney/cdp-kernel was kept. To move to the new package later:"
			kernel_commands "$1"
			return 0
		fi
		say "Removing the old package, @tlockney/cdp-kernel"
		if npm uninstall -g @tlockney/cdp-kernel >/dev/null; then
			other_runtimes
		fi
	fi
	if ! npm install -g @ganymede-notebook/cdp-kernel >/dev/null; then
		say ""
		say "npm install -g @ganymede-notebook/cdp-kernel failed (see above). Fix the"
		say "error, then run these. If npm's global directory needs root, fix npm's"
		say "prefix or run the npm commands with sudo."
		kernel_commands "$1"
		return 0
	fi
	# ganymede is already in place, so a failure here is reported but
	# doesn't fail the install.
	if ! cdp-kernel install --runtime "$1"; then
		say ""
		say "cdp-kernel install failed (see above). Ganymede itself is installed;"
		say "fix the error, then run: cdp-kernel install --runtime $1"
		return 0
	fi
	say "Installed cdp-kernel $(cdp-kernel version 2>/dev/null || echo '(version unknown)')"
}

main() {
	version=
	main=
	bin_dir=$HOME/.local/bin
	kernel=1
	runtime=node
	while [ $# -gt 0 ]; do
		case $1 in
		--version) version=${2:?--version needs a value}; shift 2 ;;
		--version=*) version=${1#*=}; shift ;;
		--main) main=1; shift ;;
		--bin-dir) bin_dir=${2:?--bin-dir needs a value}; shift 2 ;;
		--bin-dir=*) bin_dir=${1#*=}; shift ;;
		--no-kernel) kernel=; shift ;;
		--runtime) runtime=${2:?--runtime needs a value}; shift 2 ;;
		--runtime=*) runtime=${1#*=}; shift ;;
		-h | --help) usage; exit 0 ;;
		*) usage >&2; err "unknown option: $1" ;;
		esac
	done
	version=${version#v}
	[ -z "$main" ] || [ -z "$version" ] || err "use --version or --main, not both"

	has tar || err "needs tar"
	tgt=$(target)
	if [ -n "$main" ]; then
		# The rolling prerelease release.yml updates on every push to main.
		tag="main-build"
		name=ganymede-main-$tgt
		what="the latest main build"
	else
		[ -n "$version" ] || version=$(latest_version)
		tag=v$version
		name=ganymede-$version-$tgt
		what="Ganymede $version"
	fi

	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	trap 'exit 1' INT TERM
	say "Downloading $what for $tgt"
	# A main build replaces its files one at a time, so a download can
	# miss one or get a mismatched pair while a new build uploads.
	retry=
	[ -z "$main" ] || retry="; a new main build may be uploading, try again in a minute"
	fetch "$BASE/$tag/$name.tar.gz" "$tmp/$name.tar.gz" ||
		err "download failed: $BASE/$tag/$name.tar.gz$retry"
	fetch "$BASE/$tag/$name.tar.gz.sha256" "$tmp/$name.tar.gz.sha256" ||
		err "download failed: $BASE/$tag/$name.tar.gz.sha256$retry"
	(cd "$tmp" && verify "$name.tar.gz.sha256") || err "checksum mismatch for $name.tar.gz$retry"
	tar -xzf "$tmp/$name.tar.gz" -C "$tmp"

	mkdir -p "$bin_dir"
	# Copy then rename, so a running ganymede is replaced, not overwritten.
	cp "$tmp/$name/ganymede" "$bin_dir/.ganymede.new"
	chmod 755 "$bin_dir/.ganymede.new"
	# Run it before it replaces anything: a binary for the wrong system,
	# or one missing a library, fails here and the old one stays.
	if ! installed=$("$bin_dir/.ganymede.new" --version 2>&1); then
		rm -f "$bin_dir/.ganymede.new"
		err "the downloaded ganymede doesn't run on this system: $installed"
	fi
	mv -f "$bin_dir/.ganymede.new" "$bin_dir/ganymede"
	say "Installed $installed to $bin_dir/ganymede"
	if [ -n "$main" ]; then
		say "This is a build of main, not a release. Rerun with --main to update"
		say "it, or without --main to go back to the latest release."
	fi

	if [ -n "$kernel" ]; then
		install_kernel "$runtime"
	fi

	case ":$PATH:" in
	*":$bin_dir:"*) ;;
	*)
		say ""
		say "$bin_dir is not on your PATH. Add it, e.g. in ~/.profile or ~/.zshrc:"
		say "  export PATH=\"$bin_dir:\$PATH\""
		;;
	esac
	say ""
	say "Next: ganymede kernelspec list"
}

main "$@"
