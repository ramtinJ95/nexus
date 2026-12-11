import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import type { VM } from "@earendil-works/gondolin";
import { z } from "zod";
import { execOutputMaxBytes, type GuestStep } from "../guest-contract.ts";
import { pollUntil } from "../util/poll-until.ts";
import { commandMark, direct, directChecked, readGuestFile } from "./guest.ts";

/** Every boot makes it empty and private (runtime.ts), so a handle's directory and the worker never outlive the boot. */
export const commandsRoot = "/var/lib/pi-sandbox/commands";
const workerPath = `${commandsRoot}/worker.py`;
const expired = "Command status expired. Completed handles retain status for 128 commands";
const completedLimit = 128;
const outcome = z.strictObject({
	exitCode: z.number().int(),
	truncated: z.boolean(),
});
const worker = [
	"import os,pwd,select,signal,sys,time",
	"cmd,cwd,path,cleanup,deadline,user_name=sys.argv[1:]",
	"cleanup=cleanup=='true'",
	"deadline=float(deadline)",
	"if cleanup:",
	" import ctypes; ctypes.CDLL(None).prctl(36,1,0,0,0)",
	"def finish(code,trunc):",
	" with open(path+'/done.tmp','w') as f: f.write('{\"exitCode\":%d,\"truncated\":%s}'%(code,'true' if trunc else 'false'))",
	" os.rename(path+'/done.tmp',path+'/done')",
	"if not os.path.isdir(cwd):",
	` with open(path+'/output','wb') as f: f.write(('No such directory: '+cwd).encode()[:${execOutputMaxBytes}])`,
	" finish(127,False); sys.exit(0)",
	"user_pw=None",
	"if user_name:",
	" try: user_pw=pwd.getpwnam(user_name)",
	" except KeyError:",
	`  with open(path+'/output','wb') as f: f.write(('Unknown user: '+user_name+'\\n').encode()[:${execOutputMaxBytes}])`,
	"  finish(127,False); sys.exit(0)",
	" if os.geteuid()!=0 and os.geteuid()!=user_pw.pw_uid:",
	`  with open(path+'/output','wb') as f: f.write(('Cannot switch to user: '+user_name+'\\n').encode()[:${execOutputMaxBytes}])`,
	"  finish(127,False); sys.exit(0)",
	"rfd,wfd=os.pipe()",
	"pid=os.fork()",
	"if pid==0:",
	" try:",
	"  signal.signal(signal.SIGPIPE,signal.SIG_DFL)",
	"  os.setsid()",
	"  os.dup2(wfd,1); os.dup2(wfd,2)",
	"  os.close(rfd); os.close(wfd)",
	"  if user_pw is not None:",
	"   sh=user_pw.pw_shell or '/bin/sh'",
	"   if os.geteuid()==0:",
	"    os.initgroups(user_pw.pw_name,user_pw.pw_gid)",
	"    os.setgid(user_pw.pw_gid); os.setuid(user_pw.pw_uid)",
	"   os.chdir(cwd)",
	"   env={'HOME':user_pw.pw_dir,'USER':user_pw.pw_name,'LOGNAME':user_pw.pw_name,'SHELL':sh,'TERM':os.environ.get('TERM') or 'linux','PATH':'/usr/local/bin:/usr/bin:/bin'}",
	"   os.execve(sh,[sh,'-lc',cmd],env)",
	"  os.chdir(cwd)",
	"  os.execv('/bin/sh',['/bin/sh','-lc',cmd])",
	" except BaseException as e:",
	"  try: os.write(2,str(e).encode())",
	"  except OSError: pass",
	"  os._exit(127)",
	"os.close(wfd)",
	"with open(path+'/pid.tmp','w') as f: f.write(str(pid))",
	"os.rename(path+'/pid.tmp',path+'/pid')",
	"os.set_blocking(rfd,False)",
	"size=0; truncated=False; full=False; started=time.monotonic(); expired=False; killed=None; eof=False; rc=None",
	"def poll():",
	" global rc",
	" if rc is not None: return rc",
	" p,st=os.waitpid(pid,os.WNOHANG)",
	" if p: rc=os.WEXITSTATUS(st) if os.WIFEXITED(st) else -os.WTERMSIG(st)",
	" return rc",
	"with open(path+'/output','wb',buffering=0) as out:",
	" while True:",
	"  data=b''",
	"  if not eof:",
	"   r,_,_=select.select([rfd],[],[],0.05)",
	"   if r:",
	"    try: data=os.read(rfd,65536)",
	"    except BlockingIOError: data=b''",
	"    else:",
	"     if not data: eof=True",
	"  if data:",
	`   room=0 if full else max(0,${execOutputMaxBytes}-size)`,
	"   try: out.write(data[:room])",
	"   except OSError: full=True; room=0",
	"   size+=min(room,len(data)); truncated=truncated or len(data)>room",
	"   try:",
	"    if truncated and not os.path.exists(path+'/truncated'): open(path+'/truncated','w').close()",
	"   except OSError: pass",
	"  if killed is None and os.path.exists(path+'/kill'):",
	"   killed=time.monotonic()",
	"   try: os.killpg(pid,signal.SIGTERM)",
	"   except ProcessLookupError: pass",
	"  if killed is not None and time.monotonic()-killed>=2:",
	"   try: os.killpg(pid,signal.SIGKILL)",
	"   except ProcessLookupError: pass",
	"  if deadline>0 and time.monotonic()-started>deadline:",
	"   expired=True",
	"   try: os.killpg(pid,signal.SIGKILL)",
	"   except ProcessLookupError: pass",
	"   break",
	"  if poll() is not None and (cleanup or not data) and (killed is None or time.monotonic()-killed>=2): break",
	"  if eof: time.sleep(0.005)",
	"if rc is None:",
	" try:",
	"  _,st=os.waitpid(pid,0)",
	"  rc=os.WEXITSTATUS(st) if os.WIFEXITED(st) else -os.WTERMSIG(st)",
	" except ChildProcessError: rc=124 if expired else 1",
	"if cleanup:",
	" while True:",
	"  children=[]",
	"  for name in os.listdir('/proc'):",
	"   if not name.isdigit(): continue",
	"   try:",
	"    fields=open('/proc/'+name+'/stat').read().rsplit(')',1)[1].split()",
	"    if int(fields[1])==os.getpid(): children.append(int(name))",
	"   except (OSError,ValueError): pass",
	"  if not children: break",
	"  for child in children:",
	"   try: os.kill(child,signal.SIGKILL)",
	"   except ProcessLookupError: pass",
	"  while True:",
	"   try:",
	"    if os.waitpid(-1,os.WNOHANG)[0]==0: break",
	"   except ChildProcessError: break",
	"  time.sleep(0.01)",
	"try:",
	" with open(path+'/output','ab',buffering=0) as out:",
	"  for _ in range(4):",
	"   try: data=os.read(rfd,65536)",
	"   except BlockingIOError: break",
	"   if not data: break",
	`   room=0 if full else max(0,${execOutputMaxBytes}-size); out.write(data[:room]); size+=min(room,len(data)); truncated=truncated or len(data)>room`,
	"except OSError: truncated=True",
	"os.close(rfd)",
	"code=124 if expired else (rc if rc>=0 else 128-rc)",
	"finish(code,truncated)",
].join("\n");
/**
 * argv: the command's directory, then the worker's. Uses /bin/sh rather than a second Python interpreter: it makes the
 * directory, drops the launch's guest command mark so a reap of a timed-out launch leaves the worker running, and starts
 * the worker under `python3 -S` (no site.py scan) in its own session at PID $!.
 */
const launcher = `mkdir -m 700 "$1" || exit $?; shift; env -u ${commandMark} setsid python3 -S "$@" </dev/null >/dev/null 2>&1 & echo $!`;

type Command = {
	path: string;
	/** The guest PID of the command's supervisor, the worker, as its launcher printed it. */
	supervisor?: number;
	offset: number;
	decoder: StringDecoder;
	final?: { exitCode: number; truncated: boolean };
	cursor: Promise<unknown>;
};

/** A command whose supervisor exited before it wrote how the command ended, as one does when the guest's disk is full. */
export class SupervisorDied extends Error {
	constructor(disk: string) {
		super(`The guest's command supervisor exited before it recorded how the command ended, so the command is taken as failed: ${disk}. A full disk ends it so`);
	}
}

// Only the short launcher is a guest command. Long waits never hold Gondolin's
// foreground exec/file-RPC lock. Handles belong to this controller lifetime.
export class GuestProcesses {
	private commands = new Map<string, Command>();
	private vm: VM;
	/** Aborted when the controller stops, which ends every status wait and file operation so the stop can settle it (runtime.ts). */
	private stopping: AbortSignal;
	private worker: Promise<void> | undefined;
	constructor(vm: VM, stopping: AbortSignal) {
		this.vm = vm;
		this.stopping = stopping;
	}
	private read(path: string): Promise<Buffer | null> {
		return readGuestFile(this.vm, path, this.stopping);
	}
	private remove(path: string): Promise<void> {
		return this.vm.fs.deleteFile(path, { recursive: true, force: true, signal: this.stopping });
	}
	private installWorker(): Promise<void> {
		this.worker ??= this.vm.fs.writeFile(workerPath, worker, { signal: this.stopping }).catch((error: unknown) => {
			this.worker = undefined;
			throw error;
		});
		return this.worker;
	}
	/** Pre-writes worker.py during boot so the first hook does not wait on a separate file RPC. */
	preload(): Promise<void> {
		return this.installWorker();
	}
	async launch(
		cmd: GuestStep,
		cwd: string,
		cleanup = false,
		deadlineSeconds = 0,
	): Promise<string> {
		const script = typeof cmd === "string" ? cmd : cmd.script;
		const execCwd = typeof cmd === "string" ? cwd : cmd.cwd ?? cwd;
		const user = typeof cmd === "string" ? "" : cmd.user ?? "";
		const handle = randomUUID();
		const path = `${commandsRoot}/${handle}`;
		await this.installWorker();
		const started = await directChecked(this.vm, ["/bin/sh", "-c", launcher, "launcher", path, workerPath, script, execCwd, path, String(cleanup), String(deadlineSeconds), user], 30000);
		const pollSchedule = [5, 5, 10, 10, 15, 25, 50];
		let poll = 0;
		const pid = await pollUntil<Buffer>(
			async () => {
				const found = await this.read(`${path}/pid`);
				if (found !== null) return found;
				const done = await this.read(`${path}/done`);
				if (done !== null) {
					// The worker writes pid before done, so recheck pid once in case both landed between reads.
					const retry = await this.read(`${path}/pid`);
					if (retry !== null) return retry;
					const { exitCode } = outcome.parse(JSON.parse(done.toString("utf8")));
					const output = (await this.read(`${path}/output`))?.toString("utf8");
					await this.remove(path);
					throw new Error(
						`Guest command could not start: its worker wrote done but never pid, so spawning it failed (exit ${exitCode}): ${output || "(no output)"}`,
					);
				}
				return null;
			},
			{
				timeoutMs: 5000,
				intervalMs: pollSchedule.at(-1)!,
				signal: this.stopping,
				sleep: (ms, sig) => delay(Math.min(pollSchedule[Math.min(poll++, pollSchedule.length - 1)]!, ms), undefined, { signal: sig }).catch((err: unknown) => {
					if (sig?.aborted) throw sig.reason;
					throw err;
				}),
			},
		);
		if (pid === null)
			throw new Error(
				"Guest command did not start: neither its pid nor its done file appeared within 5 s. Check its working directory and image Python installation",
			);
		z.number().int().positive().parse(Number(pid.toString("utf8")));
		const supervisor = Number(started.stdout.trim());
		this.commands.set(handle, {
			path,
			...(Number.isInteger(supervisor) && supervisor > 0 ? { supervisor } : {}),
			offset: 0,
			decoder: new StringDecoder("utf8"),
			cursor: Promise.resolve(),
		});
		await this.pruneCompleted();
		return handle;
	}
	/** Forgets the oldest completed commands past the newest 128, and removes the directory of each not yet consumed. */
	private async pruneCompleted(): Promise<void> {
		if (this.commands.size <= completedLimit) return;
		const completed: [string, Command][] = [];
		for (const entry of this.commands)
			if (entry[1].final || (await this.read(`${entry[1].path}/done`)) !== null) completed.push(entry);
		for (const [handle, command] of completed.slice(0, Math.max(0, completed.length - completedLimit))) {
			const prune = command.cursor.catch(() => {}).then(() => {
				this.commands.delete(handle);
				return command.final ? undefined : this.remove(command.path);
			});
			command.cursor = prune;
			await prune;
		}
	}
	async status(
		pid: string,
		timeoutMs: number,
	): Promise<{
		pid: string;
		running: boolean;
		output: string;
		exitCode?: number;
		truncated?: boolean;
	}> {
		const command = this.commands.get(pid);
		if (!command)
			throw new Error(
				"Unknown or expired command handle. Completed status is bounded; handles do not survive stop or controller restart",
			);
		// Only short reads and output consumption share the cursor, never waits.
		if (command.final)
			return { pid, running: false, output: "", ...command.final };
		const statusSchedule = [5, 5, 10, 15, 25, 50, 100];
		let poll = 0;
		const polled = await pollUntil<{ done: Buffer | null }>(
			async () => {
				if (this.commands.get(pid) !== command) throw new Error(expired);
				const probe = command.cursor.catch(() => {}).then(() => (command.final ? null : this.read(`${command.path}/done`)));
				command.cursor = probe;
				const found = await probe;
				return found !== null || command.final ? { done: found } : null;
			},
			{
				timeoutMs,
				intervalMs: statusSchedule.at(-1)!,
				signal: this.stopping,
				sleep: (ms, sig) => delay(Math.min(statusSchedule[Math.min(poll++, statusSchedule.length - 1)]!, ms), undefined, { signal: sig }).catch((err: unknown) => {
					if (sig?.aborted) throw sig.reason;
					throw err;
				}),
			},
		);
		let done: Buffer | null = polled?.done ?? null;
		// Only the supervisor writes done, so one that died, as on a full disk, leaves its command running for good.
		if (done === null && !command.final && !(await this.supervised(command))) {
			// On the cursor, so no other status consumes the end, and removes the directory with it, while this one reads.
			const recheck = command.cursor.catch(() => {}).then(async () => {
				if (this.commands.get(pid) !== command) throw new Error(expired);
				return command.final ? null : this.read(`${command.path}/done`);
			});
			command.cursor = recheck;
			done = await recheck;
			if (done === null && !command.final) throw new SupervisorDied(await this.diskFree());
		}
		const consume = command.cursor
			.catch(() => {})
			.then(async () => {
				if (this.commands.get(pid) !== command) throw new Error(expired);
				if (command.final)
					return { pid, running: false, output: "", ...command.final };
				// done was read before output, so an output read after a done holds all of it.
				const final = done === null ? undefined : outcome.parse(JSON.parse(done.toString("utf8")));
				const bytes = (await this.read(`${command.path}/output`)) ?? Buffer.alloc(0);
				let output =
					bytes.length > command.offset
						? command.decoder.write(bytes.subarray(command.offset))
						: "";
				command.offset = Math.max(command.offset, bytes.length);
				if (final) {
					output += command.decoder.end();
					await this.remove(command.path);
					command.final = final;
				}
				return {
					pid,
					running: !final,
					output,
					truncated: final?.truncated ?? (await this.read(`${command.path}/truncated`)) !== null,
					...(final ?? {}),
				};
			});
		command.cursor = consume;
		const result = await consume;
		// The output is consumed and its directory gone, so a failed prune must not lose the result. The next launch prunes again.
		if (!result.running) await this.pruneCompleted().catch((error: unknown) => console.error(error));
		return result;
	}
	/** Whether the command's supervisor still runs: its PID is alive with the command's directory on its command line. */
	private async supervised(command: Command): Promise<boolean> {
		if (command.supervisor === undefined) return true;
		const alive = await direct(this.vm, ["grep", "-qF", command.path, `/proc/${command.supervisor}/cmdline`], 5000);
		return alive.exitCode === 0;
	}
	/** The guest root filesystem's free space, as `df` reports it, or why it could not be read. */
	private async diskFree(): Promise<string> {
		try {
			const df = await direct(this.vm, ["df", "-Pk", "/"], 5000);
			const [, size, , avail] = df.stdout.trim().split("\n").at(-1)?.split(/\s+/) ?? [];
			const gib = (k: string | undefined) => (Number(k) / 2 ** 20).toFixed(1);
			return size === undefined || Number.isNaN(Number(size)) ? `its disk's free space is unknown` : `its disk has ${gib(avail)} of ${gib(size)} GiB free`;
		} catch (error) {
			return `its disk's free space could not be read: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	async kill(pid: string): Promise<unknown> {
		const command = this.commands.get(pid);
		if (!command)
			throw new Error("Unknown command handle. Use the pid returned by exec");
		// The cursor contains only short RPCs, never the status wait.
		const kill = command.cursor
			.catch(() => {})
			.then(async () => {
				if (this.commands.get(pid) !== command) throw new Error(expired);
				if (command.final) return { pid, killRequested: false, running: false };
				await this.vm.fs.writeFile(`${command.path}/kill`, "kill\n", { signal: this.stopping });
				return { pid, killRequested: true };
			});
		command.cursor = kill;
		return kill;
	}
}
