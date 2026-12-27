# Can a Pi Projects worker run in a VM?

**Yes, on both tested hosts, even without a guest network interface.** A real Projects supervisor on the Mac drove a real Pi worker in each Linux guest. Each used Astra 6.3 High, read and wrote guest files and posted an update to the supervisor. Host credentials stayed on the Mac. This required temporary test code outside the repository; the current plugin cannot do it by changing the launch command alone.

**Recommendation:** proceed to a narrow containment prototype after review, not a default-on refactor yet. A VM can eliminate many prompts for disposable guest-local changes. It cannot make host jobs, exports, spending, network access or external actions safe by itself. AGY is a separate, unproven path.

## Evidence — 2026-12-27 UTC

Tested the existing build at `2b1e6db` (Projects 0.6.0), Pi 1.12.0 and Node 24.24.0 in both guests. Each had 2 vCPUs, 2 GiB RAM, an unprivileged worker, no host directory or agent socket mounted and no copied login state.

| Host | Actual VM | Candidate default where available |
| --- | --- | --- |
| macOS 27.3, Apple silicon, hardware virtualization enabled | Apple `container` 1.8.0, Ubuntu 24.04 arm64, kernel 6.18.56 | Apple `container run` on supported Apple silicon Macs (target macOS 26+). [One lightweight VM per container](https://github.com/apple/container/blob/main/docs/technical-overview.md), not a shared Docker VM. |
| Debian 13 x86_64, accessed over SSH | Incus 6.0.4 `--vm`, cached Debian 13 cloud image `6c6e2b38bd71`, kernel 6.12.122+deb13-amd64. `incus list`: `VIRTUAL-MACHINE`; `systemd-detect-virt`: `kvm`. | [Incus VM](https://linuxcontainers.org/incus/docs/main/explanation/instances/) with QEMU/KVM on provisioned Linux. Incus was already initialized; the host user had `incus-admin`, not direct `/dev/kvm` write access. Don't silently grant administrative access. |

**First, the unchanged plugin inside each VM.** Copied `dist`, `package.json` and the built vendor runtime, resolving dependencies from guest Pi. Ran the following in each guest with supervisor and worker together. **4/4 passed in each**: context, checklist/update and settlement; two workers configured before delivery; provider failure/retry; live model changes. The repository's `world()` uses a scripted OpenAI-compatible endpoint here, not paid inference.

```sh
node --test --test-name-pattern='a real worker gets|first message waits|a provider error|a thread.s model can change' dist/src/test/worker.test.js
```

**Then, the host/guest split with live inference.** Used `dist/src/test/helpers.js` to create isolated test projects on the Mac. Started `T01` over `start_task`, not through Rex or the coordinator picker. A throwaway `PI_BIN` test executable drove `container exec -i` or SSH plus `incus exec -T`. No TTY, network listener on the host or raw supervisor socket in the VM. This was not a Debian-native supervisor in the split runs.

1. The fixture mapped cwd, session and extension paths to guest-local paths and started guest `pi --mode rpc --session … -e …/worker-bridge.js -e …/provider.ts`. It multiplexed Pi JSON lines, worker messages and inference over exec stdio. A local guest socket satisfied the unchanged worker bridge. The host performed worker `hello` with its own token; only context lookup and a bounded text update were relayed. No host job or file operations.
2. A temporary Pi extension registered `vm-probe/gpt-6.3-astra`. Guest `set_model` and `set_thinking_level` succeeded before `prompt`. The extension sent Pi context through guest loopback and the exec pipe. The host fixed the destination to Pi `ModelRuntime`'s **`openai-codex/gpt-6.3-astra`**, fixed reasoning to `high`, and returned buffered model events. Only guest `read`, `write`, `post_update` were enabled. The host ran inference requests, not tools. This demonstrates one extension-backed alias, **not** automatic mirroring of all providers or live effort switching.
3. The guest created a fresh random marker. The task was to read `marker.txt`, copy it exactly to `reply.txt`, then post its contents. Every run took four real inference calls, zero scripted requests, returned a non-fallback update, passed guest `cmp`, saved guest session JSONL and reached `idle`. The host test workspace had no `reply.txt`.

| Guest | Normal network: returned marker | Only `lo`, empty IPv4 route table: returned marker |
| --- | --- | --- |
| Apple | `linux arm64 6.18.56 679b8fe5` | `linux arm64 6.18.56 3162432b` |
| Incus | `linux x64 6.12.122+deb13-amd64 c10564f1` | `linux x64 6.12.122+deb13-amd64 efe9238b` |

With networking, Node HTTPS returned 200 from the npm registry ping and 401 from the unauthenticated OpenAI models endpoint in both guests. Debian's existing `agent-vm` profile used a NAT bridge with a private-range deny ACL; we did not audit it. Recreated the Apple guest with `--network none --init`; masked the Incus guest's inherited NIC with instance-only `incus config device add pi-t01-vos1 eth0 none`. Both still worked because **the host had internet access**. This is not offline inference. The model channel can itself transmit data. Builds, downloads, Git remotes and external MCP servers need separate policy or preloaded dependencies.

## What does not transfer

- **Pi catalog and auth.** Both hosts listed Astra. With empty guest auth stores, RPC `get_available_models` returned zero and `set_model` rejected both the literal Astra ID and `agy/gemini-4-neon-high` with `Model not found`. `extensions/projects.ts` checks the host's scoped/available list; `src/supervisor/worker-runner.ts` configures the worker separately. Show only allowed, routable models, map the canonical ID to a guest provider, validate effort and tool support, and fail explicitly. Never copy the host environment, `~/.pi`, provider credentials or arbitrary host extensions. Scope the model relay by thread, provider, data and budget.
- **AGY is not a Pi model provider here.** `agy/…` starts a separate ACP agent (`src/supervisor/agy-worker.ts`), with its own tools, login, permissions and session lifecycle. Both hosts' `agy models` listed Gemini; Linux AGY 1.6.4 ran on both guest architectures, but `agy models` asked for sign-in and the actual Projects ACP discovery helper returned `ACP request failed`. No authenticated AGY guest turn was tested. Keep AGY optional and separate. A host ACP process executing host tools would defeat containment. A separate extension needs its own guest execution and auth proof.
- **The supervisor is a security boundary.** Pi RPC is only one connection. `extensions/worker-bridge.ts` also needs a Unix socket. `src/supervisor/daemon.ts` relies on local socket access for coordinator/viewer roles and checks tokens for workers. Even a valid worker can request `worker_start_job`; `src/supervisor/jobs.ts` spawns `sh -c` wherever the supervisor lives. Never forward the raw socket. Bind identity on the host, allowlist messages, run jobs in the guest or refuse them, and treat artifacts as untrusted data, not host paths.
- **Files and recovery.** Host absolute paths, Git worktree pointers, attachment paths, scratch inode checks and session existence checks don't follow a VM. Prefer a filtered per-thread snapshot, private writable disk and reviewed diff/artifact export. Exclude secrets and reject traversal, symlinks and conflicts. The live test did not exercise real repo synchronization, approvals, restart/resume, cancellation or concurrent guest isolation. Killing a local exec PID isn't proof of guest cleanup. The first Apple run with `sleep` as PID 1 left a defunct Pi process; the `--init` rerun did not.

## Provider choice and UI

Default to **Auto** with an explicit project override, separate from model choice. Probe installed runtime, permissions, hardware, architecture and isolation capabilities before launching. Apple also had OrbStack and UTM; Debian had QEMU 10.0.13. [Lima](https://github.com/lima-vm/lima/blob/master/website/content/en/docs/config/vmtype/_index.md) with VZ on Mac or QEMU on Linux is a plausible common alternative. None of those alternatives was validated for isolated threads. Require a private VM per thread, no implicit home/SSH mounts, network-off support and reliable exec/cleanup. Don't substitute shared-kernel containers or silently fall back to local execution. Intel Macs, other distributions, clean installs and cold image acquisition were not tested.

Hide image selection/verification, boot, readiness, guest paths, transports, session checkpoints, idle shutdown and orphan cleanup. Show isolation status, chosen provider/model, startup failures and recovery, plus explicit consent for network access, secrets, host changes and publication.

**Smallest next experiment:** repeat one loopback-only guest thread per backend on a tiny disposable repo. Run a job that writes a guest marker, interrupt the transport, then verify no host process or write, deterministic cleanup, and export only one approved diff while rejecting a symlink outside the repo. Keep the picker and AGY out of that test. Gate a broader refactor on those checks.

## Would Docker `sbx` work?

**Plausible optional provider, not a tested replacement on these hosts.** [Docker Sandboxes](https://docs.docker.com/sandboxes/architecture/) already uses a microVM per local sandbox. It is not ordinary `docker run`. Neither host had `sbx`; the Mac's Docker CLI came from OrbStack. No installation or Docker login attempted. [Docker lists](https://docs.docker.com/sandboxes-cli/install/) Apple silicon on macOS 14+ and Ubuntu 24.04+ with KVM for local Linux, not Debian. Our Debian account also lacks direct KVM access. A Debian-based *guest* does not imply Debian *host* support.

On a supported, signed-in host, repeat the marker test with a [mountless shell](https://docs.docker.com/sandboxes-cli/agents/shell/) (`sbx create --name probe shell`) or private kit containing Node, Pi and the bridge. Use [`sbx exec -i --no-progress`](https://docs.docker.com/reference/cli/sbx/exec/) without `-t` for RPC. Keep the restricted relay, verify effective network policy, then stop and remove the sandbox. Plain `sbx run` shares the current directory read-write by default. The [Antigravity kit](https://docs.docker.com/sandboxes-cli/agents/antigravity/) supports proxied Gemini API keys but starts with approval prompts disabled; it does not establish compatibility with the user's OAuth login or Projects ACP. Test `agy acp` separately, not the kit's default command.

## Review corrections (T03)

- **Secure Boot was off in the Incus guest.** It was launched with `-c security.secureboot=false`, which the evidence above omits. Booting with Incus's default was not tested, so a provider must either test it or set the option deliberately.
- **No live guest turn ran a shell command.** Only `read`, `write` and `post_update` were enabled. `bash`, `edit`, Git, package installs and builds under live inference remain untested, alongside the gaps listed under "Files and recovery".
- **Capacity was not measured.** Each guest had 2 GiB of RAM and the Debian host has 12 GiB in total. One VM per thread needs a concurrency limit; memory use and boot-to-ready time need measuring.

## Cleanup

Created two successive Apple guests and one Incus VM named `pi-t01-vos1`. Stopped and deleted them. Final inventories showed only pre-existing stopped `buildkit` and `agent-template`; querying OrbStack's machines briefly auto-started the service, which was returned to stopped. No Debian host software installed or profiles changed. Copied the existing Debian Node, Pi runtime and AGY executable into its guest. For Apple, staged Linux arm64 Node/Pi via npm and the official AGY archive (manifest SHA-512 verified); moved the temporary Mac staging folder and test fixtures to Trash. Normal package/image caches may remain. No plugin source changes or retained VM manager.
