
import { app, webContents } from "electron";
import { notify } from "./notif";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmod,
    mkdir,
    open,
    readFile,
    rename,
    rm,
    stat,
    writeFile
} from "node:fs/promises";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";

// 修改为你项目中 loadServerConfig 的实际导入路径
import { loadServerConfig } from "./server-config";

interface ServerConfig {
    serverUrl: string;
    token?: string;
}

interface UpdatePlatformEntry {
    downloadUrl: string
    version?: string
    /** 安装包 sha512（base64），服务端未下发时客户端跳过哈希校验、仅做长度校验 */
    sha512?: string
}

interface UpdateInfo {
    version: string
    /** 老写法扁平兼容项（旧 Windows 客户端读取）；新客户端仅在无平台条目时给 Windows 回退 */
    downloadUrl?: string
    /** 以平台名为键（windows / linux / darwin）；一个安装包覆盖全部架构 */
    platforms: Record<string, UpdatePlatformEntry>
}

const UPDATE_DIR = "mochi-update"
const SUCCESS_FLAG = "update-success.flag"
/** 安装回执：记录期望版本与启动时刻，下次启动比对版本是否真的更新成功。 */
const RESULT_FILE = "update-result.json"
/** 自动更新失败退避计数（持久化到 userData）。 */
const RETRY_FILE = "update-retry.json"
/** 自动更新连续失败达到该次数后进入冷却。 */
const MAX_AUTO_FAILURES = 3
/** 冷却时长：距离上次失败不足该时间，自动检查（启动/广播）不再重试；手动检查不受限。 */
const RETRY_COOLDOWN_MS = 2 * 60 * 60 * 1000

interface ResultPayload {
    expectedVersion: string
    startedAt: number
    ok?: boolean
    exitCode?: number | null
    error?: string
}

interface RetryState {
    failures: number
    lastFailAt: number
    lastVersion: string
}

/** 自身平台键：标准平台名 windows/linux/darwin（不再区分架构）。 */
function ownPlatform(): string {
    return process.platform === "win32" ? "windows"
        : process.platform === "darwin" ? "darwin"
        : process.platform === "linux" ? "linux"
        : process.platform
}

/** 按自身平台匹配更新包：精确平台条目 → 老写法扁平 downloadUrl（仅 Windows）。 */
function resolveDownloadUrl(update: UpdateInfo): string | null {
    const plats = update.platforms ?? {}
    const own = ownPlatform()
    const exact = plats[own]?.downloadUrl
    if (exact) return exact
    // 兼容老写法：没有平台条目时，仅 Windows 回退到根节点扁平 downloadUrl
    if (own === "windows" && update.downloadUrl) return update.downloadUrl
    return null
}

/** 取自身平台条目下发的 sha512（base64）；未下发返回空串。 */
function resolveSha512(update: UpdateInfo): string {
    const own = ownPlatform()
    return update.platforms?.[own]?.sha512?.trim() ?? ""
}

/** userData 下的持久化文件路径。 */
function userDataPath(name: string): string {
    return join(app.getPath("userData"), name)
}

/** 读取自动更新退避计数；文件缺失/损坏时返回空状态。 */
async function readRetryState(): Promise<RetryState> {
    try {
        const raw = await readFile(userDataPath(RETRY_FILE), "utf8")
        const parsed = JSON.parse(raw) as Partial<RetryState>
        return {
            failures: Number(parsed.failures) || 0,
            lastFailAt: Number(parsed.lastFailAt) || 0,
            lastVersion: String(parsed.lastVersion ?? "")
        }
    } catch {
        return { failures: 0, lastFailAt: 0, lastVersion: "" }
    }
}

async function writeRetryState(state: RetryState): Promise<void> {
    await writeFile(userDataPath(RETRY_FILE), JSON.stringify(state), "utf8")
}

/** 记录一次自动更新失败并累加计数。 */
async function recordFailure(version: string): Promise<void> {
    const prev = await readRetryState()
    await writeRetryState({
        failures: prev.failures + 1,
        lastFailAt: Date.now(),
        lastVersion: version
    })
}

/** 安装成功后清空退避计数。 */
async function clearRetryState(): Promise<void> {
    await rm(userDataPath(RETRY_FILE), { force: true })
}

/** 是否处于自动更新冷却期（手动检查不受此限）。 */
function inAutoCooldown(state: RetryState): boolean {
    return state.failures >= MAX_AUTO_FAILURES &&
        (Date.now() - state.lastFailAt) < RETRY_COOLDOWN_MS
}

/** 计算文件 sha512（base64），与服务端下发值比对。 */
async function hashFileSha512(filePath: string): Promise<string> {
    const buf = await readFile(filePath)
    return createHash("sha512").update(buf).digest("base64")
}

/** 追加一行独立安装日志到 userData/logs/update-install.log（失败静默，不阻断安装）。 */
function appendInstallLog(line: string): void {
    try {
        const dir = join(app.getPath("userData"), "logs")
        mkdirSync(dir, { recursive: true })
        appendFileSync(
            join(dir, "update-install.log"),
            `[${new Date().toISOString()}] ${line}\n`,
            "utf8"
        )
    } catch {
        /* 日志写入失败不阻断更新 */
    }
}

/** 从下载地址取安装包扩展名，缺省 exe。 */
function installerExt(url: string): string {
    try {
        const u = new URL(url)
        const seg = u.pathname.split("/").pop() ?? ""
        const dot = seg.lastIndexOf(".")
        if (dot > 0) return seg.slice(dot + 1).toLowerCase()
    } catch {
        /* 忽略解析失败 */
    }
    return "exe"
}

// 主进程 → 渲染进程的更新进度 / 状态事件通道（渲染层 UpdateProgressOverlay 订阅）
const UPDATE_PROGRESS_EVENT = "update:event:progress";
const UPDATE_STATE_EVENT = "update:event:state";

/** 把事件推送给所有打开的渲染窗口（登录窗/主窗都算）。 */
function broadcastUpdate(channel: string, payload: unknown): void {
    for (const wc of webContents.getAllWebContents()) {
        wc.send(channel, payload);
    }
}

let updatePromise: Promise<void> | null = null;

/**
 * 检查更新并执行安装。
 *
 * 可以在应用启动后调用：
 *
 * await checkUpdateJoin();
 *
 * 重复调用时不会同时执行多个更新流程。
 *
 * @param source 触发来源：startup=应用启动兜底检查；broadcast=服务端发布更新包后的在线广播检查。
 */
export function checkUpdateJoin(source: "startup" | "broadcast" | "manual" = "startup"): Promise<void> {
    if (updatePromise) {
        console.log(`自动更新：已有检查流程在进行，本次（来源：${source}）并入等待`)
        return updatePromise;
    }

    updatePromise = checkUpdate(source)
        .finally(() => {
            updatePromise = null;
        });

    return updatePromise;
}

/**
 * 检查服务器版本并执行更新。
 */
async function checkUpdate(source: "startup" | "broadcast" | "manual" = "startup"): Promise<void> {
    const cfg: ServerConfig = loadServerConfig();

    if (!cfg.serverUrl) {
        console.log("自动更新：未配置服务器地址，跳过检查");
        return;
    }

    const serverUrl = cfg.serverUrl.replace(/\/+$/, "");

    const headers: Record<string, string> = {};

    if (cfg.token) {
        headers.Authorization = `Bearer ${cfg.token}`;
    }

    try {
        console.log(`自动更新：开始检查（来源：${source}，平台：${ownPlatform()}）`);
        console.debug(`自动更新：服务器地址 ${serverUrl}/files/version`);
        const response = await fetch(
            `${serverUrl}/files/version`,
            {
                method: "GET",
                headers,
                signal: AbortSignal.timeout(15000)
            }
        );

        if (!response.ok) {
            throw new Error(
                `版本检查失败：HTTP ${response.status}`
            );
        }

        const update = await response.json() as UpdateInfo;

        if (!update.version) {
            throw new Error("服务器返回的更新信息不完整");
        }

        const relativeUrl = resolveDownloadUrl(update);
        if (!relativeUrl) {
            console.log(`自动更新：当前平台 ${ownPlatform()} 暂无对应更新包，跳过`);
            return;
        }

        // 自动更新在冷却期内跳过；手动检查不受退避限制。
        if (source !== "manual") {
            const retry = await readRetryState();
            if (inAutoCooldown(retry)) {
                console.log(
                    `自动更新：连续失败 ${retry.failures} 次，处于冷却期，本次跳过（来源：${source}）`
                );
                broadcastUpdate(UPDATE_STATE_EVENT, {
                    state: "latest",
                    message: "近期更新未成功，稍后将自动重试"
                });
                return;
            }
        }

        const currentVersion = app.getVersion();

        const latestVersion = semver.valid(update.version);
        const localVersion = semver.valid(currentVersion);

        if (!latestVersion || !localVersion) {
            throw new Error(
                `版本号无效：本地=${currentVersion}，服务器=${update.version}`
            );
        }

        if (!semver.gt(latestVersion, localVersion)) {
            console.log(
                `自动更新：当前已是最新版本 ${currentVersion}，无需更新（来源：${source}）`
            );
            broadcastUpdate(UPDATE_STATE_EVENT, {
                state: "latest",
                message: `已是最新版本 ${currentVersion}`
            });
            return;
        }

        console.log(
            `自动更新：发现新版本 ${currentVersion} -> ${latestVersion}（${ownPlatform()}，来源：${source}）`
        );
        console.debug(`自动更新：下载地址 ${relativeUrl}`);
        // 解析服务器下载地址
        const downloadUrl = new URL(
            relativeUrl,
            serverUrl
        ).toString();

        // 通知渲染层：发现新版本，开始下载
        broadcastUpdate(UPDATE_STATE_EVENT, {
            state: "downloading",
            version: latestVersion,
            message: `发现新版本 ${latestVersion}，开始下载更新包…`
        });

        // 下载更新包（携带服务端下发的 sha512，用于完整性校验）
        const installerPath = await downloadInstaller(
            downloadUrl,
            headers,
            resolveSha512(update)
        );

        // 通知渲染层：下载完成，准备安装
        broadcastUpdate(UPDATE_STATE_EVENT, {
            state: "installing",
            version: latestVersion,
            message: "下载完成，正在启动安装…"
        });

        // 启动安装
        await installUpdate(installerPath, latestVersion);

    } catch (err) {
        console.error("自动更新失败", err);

        // 下载/安装准备阶段失败：记录一次退避（安装阶段失败由启动回执比对兜底）。
        await recordFailure("").catch(() => {});

        broadcastUpdate(UPDATE_STATE_EVENT, {
            state: "error",
            message: err instanceof Error ? err.message : String(err)
        });

        notify({
            kind: "system",
            title: "自动更新失败",
            body: err instanceof Error
                ? err.message
                : String(err)
        });
    }
}

/**
 * 下载 NSIS 安装包。
 */
async function downloadInstaller(
    url: string,
    headers: Record<string, string>,
    expectedSha512 = ""
): Promise<string> {

    const dir = join(
        app.getPath("temp"),
        UPDATE_DIR
    );

    await mkdir(dir, { recursive: true });

    const tempPath = join(dir, "update.tmp");
    const installerPath = join(dir, `update_${ownPlatform()}.${installerExt(url)}`);

    await rm(tempPath, { force: true });

    console.log("自动更新：开始下载", url);

    // 流式下载：不设任何超时（安装包可达数百 MB，避免正常下载被超时误杀），
    // 下载完成后通过 Content-Length 校验完整性。
    let downloaded = 0;

    let response: Response;

    try {
        response = await fetch(url, {
            method: "GET",
            headers
        });
    } catch (err) {
        throw classifyDownloadError(err, url);
    }

    if (!response.ok || !response.body) {
        throw new Error(
            `下载更新包失败：HTTP ${response.status} ${response.statusText}`
        );
    }

    const expectedSize = Number(
        response.headers.get("content-length") ?? 0
    );

    // 手动分块读取：统计下载进度（推送给渲染层进度条）。
    // 注意：必须用顶部静态导入的 open，不能运行时 import("node:fs/promises")，
    // 否则 Electron 主进程会报 "a dynamic import callback was not specified"。
    const reader = (response.body as any).getReader();
    const fileHandle = await open(tempPath, "w");

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
            await fileHandle.write(chunk);
            downloaded += chunk.length;
            if (expectedSize > 0) {
                broadcastUpdate(UPDATE_PROGRESS_EVENT, {
                    phase: "download",
                    received: downloaded,
                    total: expectedSize,
                    percent: Math.min(
                        100,
                        Math.round((downloaded / expectedSize) * 100)
                    )
                });
            }
        }
    } catch (err) {
        throw classifyDownloadError(err, url);
    } finally {
        await fileHandle.close().catch(() => {});
        void reader.cancel().catch(() => {});
    }

    const fileStat = await stat(tempPath);

    if (fileStat.size <= 0) {
        throw new Error("下载的更新包为空");
    }

    if (
        expectedSize > 0 &&
        fileStat.size !== expectedSize
    ) {
        await rm(tempPath, { force: true });
        throw new Error(
            `下载的更新包不完整：期望 ${expectedSize} 字节，实际 ${fileStat.size} 字节`
        );
    }

    await rm(installerPath, { force: true });

    await rename(tempPath, installerPath);

    console.log(
        `自动更新：下载完成，大小 ${fileStat.size} 字节，路径 ${installerPath}`
    );

    // 完整性校验：服务端下发了 sha512 则必须比对；未下发时降级为仅长度校验并告警。
    if (expectedSha512) {
        let actualSha512: string;
        try {
            actualSha512 = await hashFileSha512(installerPath);
        } catch (err) {
            await rm(installerPath, { force: true });
            throw new Error(`计算更新包哈希失败：${err instanceof Error ? err.message : String(err)}`);
        }
        if (actualSha512 !== expectedSha512.trim()) {
            await rm(installerPath, { force: true });
            throw new Error(
                "更新包完整性校验失败（sha512 不匹配），已丢弃该安装包"
            );
        }
        console.log("自动更新：sha512 校验通过");
    } else {
        console.warn("自动更新：服务端未下发 sha512，仅按文件长度校验，建议升级服务端");
    }

    return installerPath;
}

/**
 * 将下载过程中的异常归类为对用户友好的中文提示。
 */
function classifyDownloadError(
    err: unknown,
    url: string
): Error {
    if (err instanceof Error && err.name === "AbortError") {
        return new Error(
            `下载更新包超时（长时间无响应）：${url}`
        );
    }

    if (err instanceof Error && "cause" in err) {
        const cause = (err as { cause?: { code?: string } }).cause;
        if (cause && (cause.code === "ECONNREFUSED" || cause.code === "ENOTFOUND")) {
            return new Error(
                `无法连接下载服务器（${cause.code}）：${url}`
            );
        }
        if (cause && cause.code === "ECONNRESET") {
            return new Error(
                `下载连接被重置：${url}，请稍后重试`
            );
        }
    }

    if (err instanceof Error && err.name === "TimeoutError") {
        return new Error(
            `下载更新包超时：${url}`
        );
    }

    return new Error(
        err instanceof Error
            ? `下载更新包失败：${err.message}`
            : `下载更新包失败：${String(err)}`
    );
}

/**
 * 启动安装。
 *
 * Windows：一键 NSIS 横幅安装器，cmd start 脱离 Electron 进程树拉起，装完模板自启。
 * Linux：下载的是 AppImage，chmod +x 后 detached 启动新实例，旧实例退出；单文件免安装覆盖。
 * macOS（dmg）及其它：无统一自动链路，保留安装包并提示手动安装，不退出应用。
 *
 * 安装结果不在此等待退出，而是写入回执文件，下次启动由 checkUpdateSuccess() 比对版本判定。
 */
async function installUpdate(
    installerPath: string,
    expectedVersion: string
): Promise<void> {
    const flagPath = userDataPath(SUCCESS_FLAG);
    const resultPath = userDataPath(RESULT_FILE);

    // 记录安装包大小到日志（路径 / 版本 / 大小）。
    let installerSize = 0;
    try {
        const st = await stat(installerPath);
        installerSize = st.size;
    } catch {
        /* 取不到大小不阻断安装 */
    }

    console.log(
        `自动更新：准备安装 期望版本=${expectedVersion} 安装包=${installerPath} 大小=${installerSize} 字节`
    );
    appendInstallLog(`开始安装 期望版本=${expectedVersion} 大小=${installerSize} 字节 路径=${installerPath}`);

    // 写入回执：下次启动比对本地版本是否等于期望版本，判定安装是否真正成功。
    const resultPayload: ResultPayload = {
        expectedVersion,
        startedAt: Date.now()
    };
    await writeFile(resultPath, JSON.stringify(resultPayload), "utf8");

    // 兼容旧提示标记（内容为期望版本），checkUpdateSuccess 优先读回执文件。
    await writeFile(flagPath, expectedVersion, "utf8");

    if (process.platform === "win32") {
        await launchWindowsInstaller(installerPath, flagPath, resultPath, resultPayload);
        return;
    }

    if (process.platform === "linux") {
        await launchLinuxAppImage(installerPath, flagPath, resultPath, resultPayload);
        return;
    }

    // 其它平台：无统一自动安装链路，保留安装包并提示手动安装，不退出应用。
    console.warn("自动更新：当前平台无自动安装链路，安装包已下载，需手动安装", installerPath);
    broadcastUpdate(UPDATE_STATE_EVENT, {
        state: "done",
        version: app.getVersion(),
        message: "当前平台安装包需手动安装"
    });
    notify({
        kind: "system",
        title: "更新包已下载",
        body: `安装包已保存：${installerPath}，请手动完成安装`
    });
}

/** 回执 / 退避：标记本次安装失败（清标记、写失败回执、记一次退避、落日志）。 */
async function markInstallFailed(
    flagPath: string,
    resultPath: string,
    resultPayload: ResultPayload,
    reason: string,
    exitCode: number | null = null
): Promise<void> {
    await rm(flagPath, { force: true }).catch(() => {});
    await writeFile(
        resultPath,
        JSON.stringify({ ...resultPayload, ok: false, exitCode, error: reason } as ResultPayload),
        "utf8"
    ).catch(() => {});
    await recordFailure(resultPayload.expectedVersion).catch(() => {});
    appendInstallLog(`安装失败：${reason} exitCode=${exitCode ?? "-"}`);
}

/**
 * Windows：一键横幅 NSIS 安装器。
 * Node 直 spawn 安装器本体（继承主进程令牌、同权限），detached 新建进程组、不继承
 * 控制台，unref 断开引用；拉起后旧实例退出，由安装器独立完成安装。
 * 不走 CMD/命令行。非静默（横幅自动走完，装完模板 doStartApp 自启），不传 /S、不传 /currentuser。
 */
async function launchWindowsInstaller(
    installerPath: string,
    flagPath: string,
    resultPath: string,
    resultPayload: ResultPayload
): Promise<void> {
    console.log("自动更新：拉起一键安装器（独立进程，横幅自动安装，无需操作）");
    appendInstallLog("拉起一键安装器（Node 直 spawn 本体，detached 独立进程，非 CMD）");

    let child: ChildProcess;
    try {
        child = spawn(installerPath, [], {
            detached: true,
            stdio: "ignore",
            windowsHide: true
        });
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.error("自动更新：安装器启动失败", err);
        await markInstallFailed(flagPath, resultPath, resultPayload, reason);
        notify({
            kind: "system",
            title: "更新失败",
            body: "无法启动安装程序：" + reason
        });
        return;
    }

    const installerPid = child.pid;
    if (installerPid !== undefined) {
        appendInstallLog(`安装器 PID=${installerPid} 路径=${installerPath}`);
    }

    child.once("error", async (err) => {
        console.error("自动更新：安装器启动失败", err);
        await markInstallFailed(flagPath, resultPath, resultPayload, err.message);
        notify({
            kind: "system",
            title: "更新失败",
            body: "无法启动安装程序：" + err.message
        });
    });

    child.once("exit", async (code, signal) => {
        appendInstallLog(`安装器进程退出 code=${code} signal=${String(signal)}`);
        if (code !== 0) {
            await markInstallFailed(flagPath, resultPath, resultPayload, `安装器退出码 ${code}`, code);
        }
    });

    child.unref();

    // 留出安装器初始化时间，再退出主程序释放安装目录文件。
    await new Promise((r) => setTimeout(r, 1000));
    appendInstallLog("主进程退出，交由安装器完成安装");
    app.quit();
}

/**
 * Linux：AppImage 单文件更新。
 * 赋予可执行权限后 detached 启动新实例并脱离当前进程树，旧实例随即退出；
 * 新实例独立运行，安装成败下次启动按版本比对兜底。
 */
async function launchLinuxAppImage(
    installerPath: string,
    flagPath: string,
    resultPath: string,
    resultPayload: ResultPayload
): Promise<void> {
    console.log("自动更新：准备启动新 AppImage 实例");
    appendInstallLog(`Linux：赋予可执行权限并拉起新 AppImage：${installerPath}`);

    try {
        await chmod(installerPath, 0o755);
    } catch (err) {
        await markInstallFailed(flagPath, resultPath, resultPayload,
            `设置可执行权限失败：${err instanceof Error ? err.message : String(err)}`);
        notify({
            kind: "system",
            title: "更新失败",
            body: "无法为更新包赋予可执行权限"
        });
        return;
    }

    const child = spawn(installerPath, [], {
        detached: true,
        stdio: "ignore"
    });

    child.once("error", async (err) => {
        console.error("自动更新：AppImage 启动失败", err);
        await markInstallFailed(flagPath, resultPath, resultPayload, err.message);
        notify({
            kind: "system",
            title: "更新失败",
            body: "无法启动更新后的程序：" + err.message
        });
    });

    // 不监听 exit：AppImage 拉起后由新实例独立运行；成败下次启动版本比对兜底。
    child.unref();

    await new Promise((r) => setTimeout(r, 1000));
    appendInstallLog("旧实例准备退出，交由新 AppImage 实例运行");
    app.quit();
}

/**
 * 检查上次更新是否成功。
 *
 * 在 app.whenReady() 中调用。读取安装回执（优先）与兼容 flag，比对本地版本是否等于
 * 期望版本：一致判成功并清退避；不一致判失败，清理标记并记一次退避，避免下次启动又被判可更新。
 */
export async function checkUpdateSuccess(): Promise<void> {
    const flagPath = userDataPath(SUCCESS_FLAG);
    const resultPath = userDataPath(RESULT_FILE);

    let expectedVersion = "";
    let result: Partial<ResultPayload> = {};

    try {
        const raw = await readFile(resultPath, "utf8");
        result = JSON.parse(raw) as Partial<ResultPayload>;
        expectedVersion = result.expectedVersion ?? "";
    } catch {
        result = {};
    }

    if (!expectedVersion) {
        try {
            expectedVersion = (await readFile(flagPath, "utf8")).trim();
        } catch {
            expectedVersion = "";
        }
    }

    // 没有任何更新标记，属于正常首次启动，不提示。
    if (!expectedVersion) {
        return;
    }

    const localVersion = app.getVersion();
    const cleaned = async () => {
        await rm(flagPath, { force: true }).catch(() => {});
        await rm(resultPath, { force: true }).catch(() => {});
    };

    const localSem = semver.valid(localVersion);
    const expectedSem = semver.valid(expectedVersion);
    const succeeded = localSem && expectedSem && semver.gte(localSem, expectedSem);

    if (succeeded) {
        await cleaned();
        await clearRetryState().catch(() => {});
        console.log(`自动更新：安装成功，当前版本 ${localVersion}`);
        notify({
            kind: "system",
            title: "更新完成",
            body: `程序已成功更新，当前版本：${localVersion}`
        });
        return;
    }

    // 安装后版本仍是旧版本：判定安装失败。
    await cleaned();
    await recordFailure(expectedVersion).catch(() => {});
    console.error(
        `自动更新：安装未成功，期望 ${expectedVersion}，当前仍为 ${localVersion}`
    );
    notify({
        kind: "system",
        title: "更新未完成",
        body: `更新未能完成，当前仍为版本 ${localVersion}。可在设置中手动检查更新重试。`
    });
}
