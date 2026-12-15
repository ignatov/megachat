#!/bin/bash
# The setup script of Megachat. It prepares a Mac for Megachat and runs the install line. Run it in a terminal:
#
#   curl -fsSL https://github.com/ignatov/megachat/releases/latest/download/setup.sh | bash
#
# Each GitHub release has this file as an asset. The script gets git, Node.js, the Central command, the login of
# Central and the Claude key of Central, and then runs `npx -y "github:ignatov/megachat#semver:x" install`. A second
# run on a ready machine changes nothing.
#
# The texts are in this file, not in resources/Megachat.properties: the script runs before Megachat is on the machine.
# The script is for /bin/bash 3.2 of macOS. All code is in `main`, so bash runs no step before it read all of the
# script from the pipe. Each command that does not ask the user reads /dev/null, and `central login` reads the
# terminal. The script shows no output of `central status` or `central add claude-code`, because the base URL of
# Central holds a key.

set -u

# The Node.js that the script downloads when the PATH has no Node.js 22.19 or later. A constant gives the same Node.js
# to each run.
NODE_VERSION=24.22.3
NODE_MINIMUM_MAJOR=22
NODE_MINIMUM_MINOR=19
INSTALL_SPEC='github:ignatov/megachat#semver:x'
CENTRAL_INSTALLER=https://central-cli.labs.jb.gg/install.sh

say() {
  printf '[megachat setup] %s\n' "$*"
}

stop() {
  printf '[megachat setup] %s\n' "$*" >&2
  exit 1
}

# Gives 0 when the `node` of the PATH is 22.19 or later and `npx` is on the PATH.
node_is_new_enough() {
  local version major minor rest
  command -v node >/dev/null 2>&1 || return 1
  command -v npx >/dev/null 2>&1 || return 1
  version=$(node --version </dev/null 2>/dev/null) || return 1
  version=${version#v}
  case $version in
    *.*) ;;
    *) return 1 ;;
  esac
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  case $major in ''|*[!0-9]*) return 1 ;; esac
  case $minor in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt "$NODE_MINIMUM_MAJOR" ] && return 0
  [ "$major" -eq "$NODE_MINIMUM_MAJOR" ] && [ "$minor" -ge "$NODE_MINIMUM_MINOR" ]
}

# Downloads Node.js NODE_VERSION into a new temporary directory, checks the archive with SHASUMS256.txt and extracts
# it. Sets NODE_BIN to the bin directory of that Node.js. The script does not remove the directory.
download_node() {
  local architecture archive base directory expected actual
  case $(uname -m) in
    arm64) architecture=arm64 ;;
    x86_64) architecture=x64 ;;
    *) stop "Megachat has no Node.js for the processor $(uname -m). Install Node.js 22.19 or later, then run the setup line again." ;;
  esac
  archive="node-v$NODE_VERSION-darwin-$architecture.tar.gz"
  base="https://nodejs.org/dist/v$NODE_VERSION"
  directory=$(mktemp -d "${TMPDIR:-/tmp}/megachat-node.XXXXXX") || stop "Megachat cannot make a temporary directory for Node.js."
  say "The PATH has no Node.js $NODE_MINIMUM_MAJOR.$NODE_MINIMUM_MINOR or later. Megachat downloads Node.js $NODE_VERSION into $directory."
  curl -fsSL -o "$directory/$archive" "$base/$archive" </dev/null \
    || stop "The download of $base/$archive failed. Check the network, then run the setup line again."
  curl -fsSL -o "$directory/SHASUMS256.txt" "$base/SHASUMS256.txt" </dev/null \
    || stop "The download of $base/SHASUMS256.txt failed. Check the network, then run the setup line again."
  expected=$(awk -v name="$archive" '$2 == name { print $1 }' "$directory/SHASUMS256.txt")
  actual=$(shasum -a 256 "$directory/$archive" </dev/null | awk '{ print $1 }')
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    stop "The checksum of $archive is wrong, so Megachat does not use it. Run the setup line again."
  fi
  tar -xzf "$directory/$archive" -C "$directory" </dev/null || stop "Megachat cannot extract $directory/$archive."
  NODE_BIN="$directory/node-v$NODE_VERSION-darwin-$architecture/bin"
  [ -x "$NODE_BIN/npx" ] || stop "The archive $archive has no npx."
  say "The checksum of $archive is correct."
}

# Selects Air CLI (~/.local/bin/air) when present and usable, else falls back to Central CLI (~/.local/bin/central).
# Sets CENTRAL to the chosen path and CLI_ADD_SUBCOMMAND to "agents add" (v3+) or "add" (v1/v2). Gives 1 when neither
# command is executable. Does not probe `central --version` when only `central` exists.
select_cli() {
  local air="$HOME/.local/bin/air"
  local central="$HOME/.local/bin/central"
  local version major
  CENTRAL=""
  CLI_ADD_SUBCOMMAND="add"
  if [ -x "$air" ]; then
    version=$("$air" --version </dev/null 2>/dev/null) || version=""
    major=$(printf '%s\n' "$version" | awk 'NR == 1 {
      line = tolower($0)
      sub(/^jetbrains[[:space:]]+/, "", line)
      if (match(line, /^(air|central)([[:space:]]+cli)?([[:space:]]+version)?[[:space:]]+v?[0-9]+\.[0-9]+/)) {
        s = substr(line, RSTART, RLENGTH)
        sub(/^.*[[:space:]]v?/, "", s)
        sub(/\..*$/, "", s)
        print s
      }
    }')
    if [ -n "$major" ] || [ ! -x "$central" ]; then
      CENTRAL="$air"
      if [ -z "$major" ] || [ "$major" -ge 3 ]; then
        CLI_ADD_SUBCOMMAND="agents add"
      fi
      return 0
    fi
  fi
  if [ -x "$central" ]; then
    CENTRAL="$central"
    CLI_ADD_SUBCOMMAND="add"
    return 0
  fi
  return 1
}

# Gives 0 when `central status` or `air status` shows a login. Without a login, status exits with 0, and a line of its
# output has "Auth" and "not connected".
central_has_login() {
  local status
  status=$("$CENTRAL" status </dev/null 2>&1) || return 1
  if printf '%s\n' "$status" | grep -q 'Auth.*not connected'; then
    return 1
  fi
  return 0
}

# Gives 0 when ~/.claude/settings.json has the Air or Central entry of Claude Code: a key helper that calls air or
# central, and a base URL. `add claude-code` writes the file and a backup at each run, so the script runs it only
# without the entry.
claude_entry_present() {
  local settings="$HOME/.claude/settings.json"
  [ -f "$settings" ] || return 1
  grep -qE '"apiKeyHelper"[[:space:]]*:[[:space:]]*"[^"]*(central|air)' "$settings" || return 1
  grep -q '"ANTHROPIC_BASE_URL"' "$settings"
}

main() {
  local platform terminal acp_config npx_command npx_path code log

  # 1. The platform.
  platform=$(uname -s 2>/dev/null)
  if [ "$platform" != Darwin ]; then
    stop "Megachat supports only macOS. This platform is ${platform:-unknown}."
  fi
  say "The platform is macOS."

  # 2. git. npx runs git at each start of Megachat. On macOS, /usr/bin/git fails until the Command Line Tools are
  # installed.
  if ! git --version </dev/null >/dev/null 2>&1; then
    xcode-select --install </dev/null
    stop "git is not available. Install the Command Line Tools in the dialog of macOS, then run the setup line again."
  fi
  say "git is available."

  # 3. Node.js for the install line. The IDE runs Megachat with its own Node.js.
  if node_is_new_enough; then
    npx_command=$(command -v npx)
    npx_path=$PATH
    say "The install line uses Node.js $(node --version </dev/null 2>/dev/null) from the PATH."
  else
    download_node
    npx_command="$NODE_BIN/npx"
    npx_path="$NODE_BIN:$PATH"
  fi

  # 4. The Air or Central command.
  if ! select_cli; then
    say "The Central command is not at $HOME/.local/bin/central. Megachat runs the installer of Central from $CENTRAL_INSTALLER."
    curl -fsSL "$CENTRAL_INSTALLER" </dev/null | bash
    select_cli || stop "The installer of Central did not install $HOME/.local/bin/central. Install the JetBrains Central CLI, then run the setup line again."
  fi
  say "The Central command is at $CENTRAL."

  # 5. The login of Central. The standard input of this script is the pipe of curl, and `central login` needs a
  # terminal. Each message gives the full path of the Central command, because the installer of Central does not put
  # ~/.local/bin on the PATH.
  if ! central_has_login; then
    terminal=${MEGACHAT_SETUP_TTY:-/dev/tty}
    if ! { : <"$terminal"; } 2>/dev/null; then
      stop "Central has no login, and Megachat cannot open the terminal $terminal for \"central login\". Run \"$CENTRAL login\" in a terminal, then run the setup line again."
    fi
    say "Central has no login. Log in to Central now."
    "$CENTRAL" login <"$terminal"
    central_has_login || stop "Central still has no login. Run \"$CENTRAL login\" in a terminal, then run the setup line again."
  fi
  say "Central has a login."

  # 6. The Claude key of Central. Megachat puts the directory of the Central command on the PATH of the key helper,
  # so the script changes no shell file.
  if claude_entry_present; then
    say "$HOME/.claude/settings.json has the Central entry of Claude Code."
  else
    if [ "$CLI_ADD_SUBCOMMAND" = "agents add" ]; then
      "$CENTRAL" agents add claude-code </dev/null >/dev/null 2>&1
    else
      "$CENTRAL" add claude-code </dev/null >/dev/null 2>&1
    fi
    code=$?
    if [ "$code" -eq 0 ]; then
      say "Central added its entry of Claude Code to $HOME/.claude/settings.json."
    else
      say "\"${CENTRAL##*/} $CLI_ADD_SUBCOMMAND claude-code\" failed with the exit code $code. A Claude child then uses the pi route of Central. To see the reason, run \"$CENTRAL $CLI_ADD_SUBCOMMAND claude-code\" in a terminal."
    fi
  fi

  # 7. An empty acp.json. The install line refuses an empty file. The file is the same as for the install line.
  acp_config=${MEGACHAT_ACP_CONFIG:-$HOME/.jetbrains/acp.json}
  if [ -f "$acp_config" ] && ! LC_ALL=C grep -q '[^[:space:]]' "$acp_config"; then
    printf '{}\n' >"$acp_config" || stop "Megachat cannot write $acp_config."
    say "$acp_config was empty. Megachat wrote {} to it."
  fi

  # 8. The install line. Its exit code is the exit code of the script. The output goes to the screen and to a log, so
  # a failure that prints nothing on the screen still leaves the reason, or its absence, in a file.
  say "Megachat runs the install line: npx -y \"$INSTALL_SPEC\" install"
  # A fixed name in the private temporary directory of the user: each run replaces the log, so a second run adds no file.
  log="${TMPDIR:-/tmp}/megachat-setup.log"
  # `tee` keeps the output on the screen. The code of the install line is the first code of the pipe.
  PATH=$npx_path "$npx_command" -y "$INSTALL_SPEC" install </dev/null 2>&1 | tee "$log"
  code=${PIPESTATUS[0]}
  if [ "$code" -ne 0 ]; then
    printf '[megachat setup] %s\n' "The install line failed with the exit code $code. The log is $log." >&2
    printf '[megachat setup] %s\n' "The last lines of the log:" >&2
    tail -n 20 "$log" >&2
    printf '[megachat setup] %s\n' "A stale npx cache can cause a failure with no text. Run \"rm -rf ~/.npm/_npx\", then run the setup line again." >&2
    exit "$code"
  fi

  # 9. The steps in the IDE.
  say "Megachat is installed."
  # The install line names the next step in Air for the case that it took, in its line that starts with "Next step".
  summary=$(grep '^Next step' "$log" | tail -n 1)
  if [ -n "$summary" ]; then say "$summary"; fi
  say "Megachat needs an IDE build with the Air support for Megachat."
  say "The first start of Megachat in the IDE takes about 30 to 100 seconds, because npx installs the last release. Each start needs the network."
}

main "$@"
