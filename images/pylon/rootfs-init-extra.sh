# Gondolin's /init runs this as root on every boot from the image, just before it starts sandboxd, so no exec
# can see the guest without it. Gondolin sets no hostname, which leaves the kernel's at "(none)", and sudo
# then warns on every call that it cannot resolve it. Docker owns /etc/hosts and /etc/hostname inside its
# containers, so the image cannot ship them, and they are written here. A pylon resumed from a checkpoint
# keeps the name of the boot that made the checkpoint.
printf 'pylon\n' > /etc/hostname
# Both families, or a lookup that asks for IPv6 first falls through to Gondolin's DNS and gets a synthetic address.
# glibc answers an IPv4 lookup of a ::1 entry with 127.0.0.1, so either loopback may come back for IPv4.
printf '127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n127.0.1.1\tpylon\n::1\tpylon\n' > /etc/hosts
printf 'pylon' > /proc/sys/kernel/hostname
# A pause stops the outbox's sender, and Claude's hooks start one only when they next run, so every boot, a wake
# included, starts one for the events a pause left behind. Skip spawning Node when the spool is empty.
set -- /home/user/.nexus/outbox/*.json
if [ -e "$1" ]; then
  runuser -u user -- setsid -f /usr/local/bin/node /usr/local/bin/nexus-outbox.ts </dev/null >/dev/null 2>&1 || true
fi
# sandboxd never reaps the orphans it adopts as PID 1, and guest commands orphan processes all the time: every
# exec's worker outlives its launcher (src/pylon-vm/processes.ts), sshd sessions outlive their monitors, and the
# outbox sender above starts detached. tini as PID 1 reaps them all and runs sandboxd as its child. Gondolin
# inserts this file just before its own `exec /usr/bin/sandboxd`, so this exec takes that one's place.
# sandboxd sets no SIGPIPE disposition, which PID 1 did not need, and as tini's child a write to an exec's closed
# stdin would kill it and the guest. Its execs inherit the ignore, and Python, which runs a running pylon's guest
# commands (src/pylon-vm/guest.ts), restores SIGPIPE for the commands it starts.
# A serial console write can block forever after a lost UART interrupt. sandboxd answers every command,
# so its output must never depend on that console. Discard it rather than fill RAM-backed /var/log.
trap '' PIPE
exec /usr/bin/tini -- /usr/bin/sandboxd >/dev/null 2>&1
