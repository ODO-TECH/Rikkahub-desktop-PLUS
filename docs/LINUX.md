# Linux x64 package

This archive contains the Linux x64 Bun server, the built web UI, icons, and bundled fonts. It does not include a desktop window shell; use a browser to open the local web app.

1. Extract `Rikkahub_<version>_linux_x64.tar.gz`.
2. Enter the extracted `rikkahub-pc/` directory.
3. Start the app:

   ```bash
   PORT=17455 RIKKAHUB_PC_DATA_DIR="$PWD/pc-data" ./rikkahub-pc --no-open
   ```

4. Open `http://127.0.0.1:17455` in a browser.

Keep `rikkahub-pc`, `web-ui/`, `fonts/`, and `icons/` together. The app stores its local settings, database, and other runtime data in `pc-data/`; back up this directory before upgrading. Stop the running process before replacing the program files.

The archive also includes `rikkahub-sandbox`. Keep it alongside `rikkahub-pc`.
To enable the native file sandbox, run as an ordinary user:

```bash
RIKKAHUB_SANDBOX=restricted ./rikkahub-pc --no-open
```

This requires enabled Landlock ABI 3 or newer (normally Linux 6.2+), and fails
instead of falling back to unrestricted execution. The launcher protects file
content writes outside the data directory and declared workspaces, and filters
unneeded system calls. Some metadata changes, reads, and networking remain
available. Extra writable directories must exist and take effect after restart.
CPU and memory are unlimited by default. The generous task ceiling requires
cgroup v2 delegation; its absence is reported separately from file protection.
Explicit resource quotas require successful enforcement. See the `docs/REIMU-*`
records in the source tree for configuration and scope.

On the tested WSL configuration, granted directories on the Windows `/mnt/d`
mount fail the post-enforcement write check even though ordinary writes work.
Use the Debian/Linux filesystem for writable data and workspaces in restricted
mode. The launcher exits with a clear error instead of disabling protection.

On a Linux desktop, automatic browser launch is handled by the original ordinary
user process, preserving its HOME and desktop environment. The browser does not
inherit Landlock/seccomp from the backend. Without DISPLAY or WAYLAND_DISPLAY,
the app prints the local URL instead; no browser utility is required.

The launcher remains alive while the protected backend is running. SIGTERM,
SIGHUP and loss of the original parent stop the backend and reclaim detached
tool descendants. Internal restart returns through the original launcher and
installs a fresh sandbox. To disable the sandbox, save the setting, fully stop
the original process, then start the app again. In containers, restart the
container itself. Sandbox settings are under General → Application.

The archive targets x86_64 Linux. `zip`, `unzip`, `curl`, `fontconfig`, and system TTS tools are optional runtime utilities; install them from your distribution when you use the corresponding features.

Optional-tool diagnostics run asynchronously after the service becomes ready;
missing clipboard or TTS utilities do not delay the local page. The ordinary
Linux supervisor observes startup via file notifications, with a polling fallback
when notifications are unavailable. Backend and browser validation remain active.

For reproducible startup measurements with temporary data, the source tree includes
`scripts/benchmark-linux-startup.py`. Run it as an ordinary user and pass `--exe`
to measure an extracted binary. It retains OS file caches and uses a test desktop
opener; it does not measure real browser rendering.
