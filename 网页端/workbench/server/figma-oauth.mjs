// Shared Figma OAuth implementation for the retained design app and local workbench.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual, } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import {canonicalizeFigmaTargetParameters,normalizeFigmaNodeId,normalizeFigmaPageId,parseFigmaFilePath} from '../frontend-tools/figma-file-path.mjs';
import {downloadFigmaAsset,figmaExportContentType} from './figma-export-assets.mjs';
const legacyDataPath = (name) => join(process.env.DESIGN_STUDIO_DATA_DIR?.trim()
    ? resolve(process.env.DESIGN_STUDIO_DATA_DIR.trim())
    : join(process.cwd(), '.design-studio'), name);
const AUTH_PREFIX = '/api/auth/figma';
const FIGMA_API_ORIGIN = 'https://api.figma.com';
const LOCAL_REDIRECT_ORIGIN = 'http://design-studio.local';
const FLOW_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
const MAX_METADATA_KEYS = 20;
const MAX_IDS_LENGTH = 4_000;
const MAX_NODE_IDS = 100;
const SAFE_FILE_KEY = /^[A-Za-z0-9_-]{6,256}$/;
const SAFE_NODE_ID = /^[A-Za-z0-9:_;.-]{1,160}$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{32,128}$/;
const SAFE_TEAM_ID = /^\d{5,32}$/;
const SAFE_PROJECT_ID = /^\d{5,32}$/;
const MAX_SYNC_FILES = 60;
const RECENT_CATALOG_VERIFICATION_MS = 60_000;
const SYNC_METADATA_BATCH = 10;
const SESSION_STORAGE_AAD = Buffer.from('design-studio:figma-oauth-sessions:v1');
const oauthServerHandlers = new WeakMap();
export function getFigmaOAuthMiddlewareForServer(server) { return server && oauthServerHandlers.get(server) || null; }
const CORE_OAUTH_SCOPES = [
    'current_user:read',
    'file_content:read',
    'file_metadata:read',
];
function oauthScopes() {
    return CORE_OAUTH_SCOPES;
}
export function createFigmaOAuthMiddleware(options) {
    let catalogCandidates = options.getCatalogCandidates;
    const catalogBackoff = new Map();
    const recentCatalogFiles = new Map();
    const catalogChecks = new Map();
    const namespace = options.cookieNamespace?.trim() ?? '';
    if (namespace && !/^[A-Za-z0-9_-]{1,80}$/.test(namespace)) {
        throw new Error('Invalid Figma OAuth cookie namespace.');
    }
    const suffix = namespace ? `_${namespace}` : '';
    const FLOW_COOKIE = `design_studio_figma_flow${suffix}`;
    const HANDOFF_COOKIE = `design_studio_figma_handoff${suffix}`;
    const SESSION_COOKIE = `design_studio_figma_session${suffix}`;
    const resolveDesignStudioDataPath = (name) => options.dataDirectory
        ? resolve(options.dataDirectory, name)
        : legacyDataPath(name);
    function teamIdFromValue(value) {
        const trimmed = value.trim();
        if (!trimmed)
            return null;
        if (SAFE_TEAM_ID.test(trimmed))
            return trimmed;
        const fromPath = trimmed.match(/\/(?:files\/)?team\/(\d{5,32})(?=[/?#]|$)/i);
        if (fromPath)
            return fromPath[1];
        const fromQuery = trimmed.match(/[?&]team[_-]?id=(\d{5,32})(?=&|$)/i);
        return fromQuery?.[1] ?? null;
    }
    function normalizeTeamIds(values) {
        const items = Array.isArray(values)
            ? values
            : typeof values === 'string'
                ? values.split(/[\n,]+/)
                : [];
        const ids = [];
        const invalid = [];
        for (const item of items) {
            const raw = String(item).trim();
            if (!raw)
                continue;
            const teamId = teamIdFromValue(raw);
            if (teamId)
                ids.push(teamId);
            else
                invalid.push(raw);
        }
        if (invalid.length > 0) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_TEAM_ID',
                message: `无效的 team_id：${invalid.join(', ')}`,
            });
        }
        return [...new Set(ids)];
    }
    function readConfiguredTeamIds(options) {
        try {
            const value = JSON.parse(readFileSync(resolveDesignStudioDataPath('figma-library-config.json'), 'utf8'));
            return normalizeTeamIds(value.teamIds);
        }
        catch {
            return normalizeTeamIds(options.teamIds ?? []);
        }
    }
    function persistConfiguredTeamIds(teamIds) {
        const configPath = resolveDesignStudioDataPath('figma-library-config.json');
        const temporaryPath = `${configPath}.${process.pid}.${randomUrlSafe(6)}.tmp`;
        mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
        writeFileSync(temporaryPath, JSON.stringify({ version: 1, teamIds }, null, 2), {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
        });
        renameSync(temporaryPath, configPath);
    }
    function readJsonBody(request) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            request.on('data', (chunk) => {
                size += chunk.length;
                if (size > 64 * 1024) {
                    reject(new ApiError({
                        status: 413,
                        code: 'BODY_TOO_LARGE',
                        message: '请求体过大。',
                    }));
                    request.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            request.on('end', () => {
                try {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    resolve(raw ? JSON.parse(raw) : {});
                }
                catch {
                    reject(new ApiError({
                        status: 400,
                        code: 'INVALID_JSON',
                        message: '请求体必须是 JSON。',
                    }));
                }
            });
            request.on('error', reject);
        });
    }
    class ApiError extends Error {
        status;
        code;
        retryAfterSeconds;
        invalidatesSession;
        constructor({ status, code, message, retryAfterSeconds, invalidatesSession = false, }) {
            super(message);
            this.name = 'ApiError';
            this.status = status;
            this.code = code;
            this.retryAfterSeconds = retryAfterSeconds;
            this.invalidatesSession = invalidatesSession;
        }
    }
    const pendingFlows = new Map();
    const handoffs = new Map();
    const sessions = new Map();
    const refreshes = new Map();
    function randomUrlSafe(bytes = 32) {
        return randomBytes(bytes).toString('base64url');
    }
    function hashForPkce(value) {
        return createHash('sha256').update(value).digest('base64url');
    }
    function isRecord(value) {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    function sessionEncryptionKey(options) {
        return createHash('sha256')
            .update('design-studio:figma-oauth-key:v1\0')
            .update(options.clientId)
            .update('\0')
            .update(options.clientSecret)
            .digest();
    }
    function normalizeStoredSession(value) {
        if (!isRecord(value) || !isRecord(value.user))
            return null;
        const { accessToken, refreshToken, expiresAt, sessionExpiresAt, user, } = value;
        if (typeof accessToken !== 'string'
            || accessToken.length === 0
            || (refreshToken !== undefined
                && (typeof refreshToken !== 'string' || refreshToken.length === 0))
            || typeof expiresAt !== 'number'
            || !Number.isFinite(expiresAt)
            || typeof sessionExpiresAt !== 'number'
            || !Number.isFinite(sessionExpiresAt)
            || sessionExpiresAt <= Date.now()
            || typeof user.id !== 'string'
            || typeof user.handle !== 'string'
            || typeof user.email !== 'string'
            || typeof user.img_url !== 'string') {
            return null;
        }
        return {
            accessToken,
            ...(typeof refreshToken === 'string' ? { refreshToken } : {}),
            expiresAt,
            sessionExpiresAt,
            user: {
                id: user.id,
                handle: user.handle,
                email: user.email,
                img_url: user.img_url,
            },
        };
    }
    function persistPendingFlows() {
        try {
            const pendingPath = resolveDesignStudioDataPath('figma-oauth-pending.json');
            const payload = JSON.stringify({
                version: 1,
                flows: [...pendingFlows.entries()],
            });
            const temporaryPath = `${pendingPath}.${process.pid}.${randomUrlSafe(6)}.tmp`;
            mkdirSync(dirname(pendingPath), { recursive: true, mode: 0o700 });
            writeFileSync(temporaryPath, payload, {
                encoding: 'utf8',
                flag: 'wx',
                mode: 0o600,
            });
            renameSync(temporaryPath, pendingPath);
        }
        catch (error) {
            console.warn('Could not persist the Figma OAuth login flow.', error);
        }
    }
    function restorePendingFlows() {
        try {
            const pendingPath = resolveDesignStudioDataPath('figma-oauth-pending.json');
            const payload = JSON.parse(readFileSync(pendingPath, 'utf8'));
            if (!isRecord(payload) || payload.version !== 1 || !Array.isArray(payload.flows)) {
                return;
            }
            const now = Date.now();
            for (const entry of payload.flows) {
                if (!Array.isArray(entry) || entry.length !== 2)
                    continue;
                const [id, flow] = entry;
                if (typeof id !== 'string' || !isRecord(flow))
                    continue;
                if (typeof flow.state !== 'string'
                    || typeof flow.verifier !== 'string'
                    || typeof flow.returnTo !== 'string'
                    || typeof flow.createdAt !== 'number'
                    || !Number.isFinite(flow.createdAt)
                    || now - flow.createdAt > FLOW_TTL_MS) {
                    continue;
                }
                pendingFlows.set(id, {
                    state: flow.state,
                    verifier: flow.verifier,
                    returnTo: flow.returnTo,
                    createdAt: flow.createdAt,
                    ...(typeof flow.handoffId === 'string' ? { handoffId: flow.handoffId } : {}),
                });
                if (typeof flow.handoffId === 'string') {
                    handoffs.set(flow.handoffId, { createdAt: flow.createdAt, returnTo: flow.returnTo });
                }
            }
        }
        catch {
            // First run, or the pending-flow file is missing/corrupt.
        }
    }
    function persistSessions(options) {
        if (!configured(options))
            return;
        try {
            const sessionStoragePath = resolveDesignStudioDataPath('figma-oauth-sessions.enc');
            const plaintext = Buffer.from(JSON.stringify({
                version: 1,
                sessions: [...sessions.entries()],
            }));
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', sessionEncryptionKey(options), iv);
            cipher.setAAD(SESSION_STORAGE_AAD);
            const ciphertext = Buffer.concat([
                cipher.update(plaintext),
                cipher.final(),
            ]);
            const envelope = JSON.stringify({
                version: 1,
                iv: iv.toString('base64url'),
                tag: cipher.getAuthTag().toString('base64url'),
                ciphertext: ciphertext.toString('base64url'),
            });
            const temporaryPath = `${sessionStoragePath}.${process.pid}.${randomUrlSafe(6)}.tmp`;
            mkdirSync(dirname(sessionStoragePath), {
                recursive: true,
                mode: 0o700,
            });
            writeFileSync(temporaryPath, envelope, {
                encoding: 'utf8',
                flag: 'wx',
                mode: 0o600,
            });
            renameSync(temporaryPath, sessionStoragePath);
        }
        catch (error) {
            console.warn('Could not persist the local Figma OAuth session.', error);
        }
    }
    function restoreSessions(options) {
        if (!configured(options))
            return;
        try {
            const sessionStoragePath = resolveDesignStudioDataPath('figma-oauth-sessions.enc');
            const envelope = JSON.parse(readFileSync(sessionStoragePath, 'utf8'));
            if (!isRecord(envelope)
                || envelope.version !== 1
                || typeof envelope.iv !== 'string'
                || typeof envelope.tag !== 'string'
                || typeof envelope.ciphertext !== 'string') {
                return;
            }
            const iv = Buffer.from(envelope.iv, 'base64url');
            const tag = Buffer.from(envelope.tag, 'base64url');
            if (iv.length !== 12 || tag.length !== 16)
                return;
            const decipher = createDecipheriv('aes-256-gcm', sessionEncryptionKey(options), iv);
            decipher.setAAD(SESSION_STORAGE_AAD);
            decipher.setAuthTag(tag);
            const plaintext = Buffer.concat([
                decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
                decipher.final(),
            ]);
            const stored = JSON.parse(plaintext.toString('utf8'));
            if (!isRecord(stored)
                || stored.version !== 1
                || !Array.isArray(stored.sessions)) {
                return;
            }
            for (const item of stored.sessions) {
                if (!Array.isArray(item)
                    || item.length !== 2
                    || typeof item[0] !== 'string'
                    || !SAFE_SESSION_ID.test(item[0])) {
                    continue;
                }
                const session = normalizeStoredSession(item[1]);
                if (session)
                    sessions.set(item[0], session);
            }
        }
        catch (error) {
            const code = isRecord(error) && typeof error.code === 'string'
                ? error.code
                : '';
            if (code !== 'ENOENT') {
                console.warn('Could not restore the local Figma OAuth session.', error);
            }
        }
    }
    function parseCookies(request) {
        const header = request.headers.cookie;
        if (!header)
            return new Map();
        return new Map(header.split(';').flatMap((part) => {
            const separator = part.indexOf('=');
            if (separator < 0)
                return [];
            const key = part.slice(0, separator).trim();
            const rawValue = part.slice(separator + 1).trim();
            try {
                return [[key, decodeURIComponent(rawValue)]];
            }
            catch {
                return [];
            }
        }));
    }
    function serializeCookie(name, value, { maxAge, secure, }) {
        return [
            `${name}=${encodeURIComponent(value)}`,
            'Path=/',
            'HttpOnly',
            'SameSite=Lax',
            `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
            secure ? 'Secure' : '',
        ]
            .filter(Boolean)
            .join('; ');
    }
    function setNoStore(response) {
        response.setHeader('Cache-Control', 'no-store');
    }
    function sendJson(response, status, value) {
        setNoStore(response);
        response.statusCode = status;
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.end(JSON.stringify(value));
    }
    function redirect(response, location) {
        setNoStore(response);
        response.statusCode = 302;
        response.setHeader('Location', location);
        response.end();
    }
    function sendApiError(response, error) {
        if (error instanceof ApiError) {
            if (error.retryAfterSeconds !== undefined) {
                response.setHeader('Retry-After', String(error.retryAfterSeconds));
            }
            sendJson(response, error.status, {
                error: error.code,
                message: error.message,
                ...(error.retryAfterSeconds === undefined
                    ? {}
                    : { retryAfterSeconds: error.retryAfterSeconds }),
            });
            return;
        }
        console.error('Unexpected Figma OAuth middleware error.', error);
        sendJson(response, 500, {
            error: 'INTERNAL_ERROR',
            message: 'Figma OAuth 服务发生了未预期的错误。',
        });
    }
    function valuesMatch(left, right) {
        const leftBuffer = Buffer.from(left);
        const rightBuffer = Buffer.from(right);
        return (leftBuffer.length === rightBuffer.length &&
            timingSafeEqual(leftBuffer, rightBuffer));
    }
    function configurationIssue(options) {
        if (!options.clientId || !options.clientSecret || !options.redirectUri) {
            return '缺少 FIGMA_OAUTH_CLIENT_ID、FIGMA_OAUTH_CLIENT_SECRET 或 FIGMA_OAUTH_REDIRECT_URI。';
        }
        try {
            const redirectUri = new URL(options.redirectUri);
            if (redirectUri.protocol !== 'http:' && redirectUri.protocol !== 'https:') {
                return 'FIGMA_OAUTH_REDIRECT_URI 必须是 http 或 https URL。';
            }
        }
        catch {
            return 'FIGMA_OAUTH_REDIRECT_URI 不是有效 URL。';
        }
        return null;
    }
    function configured(options) {
        return configurationIssue(options) === null;
    }
    function assertConfigured(options) {
        const issue = configurationIssue(options);
        if (issue) {
            throw new ApiError({
                status: 503,
                code: 'FIGMA_OAUTH_NOT_CONFIGURED',
                message: issue,
            });
        }
    }
    function normalizeUser(value) {
        if (!isRecord(value)) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_PROFILE_INVALID',
                message: 'Figma 返回了无法识别的账号信息。',
            });
        }
        const { id, handle, email, img_url: imageUrl } = value;
        if (typeof id !== 'string' || typeof handle !== 'string') {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_PROFILE_INVALID',
                message: 'Figma 返回的账号信息不完整。',
            });
        }
        return {
            id,
            handle,
            email: typeof email === 'string' ? email : '',
            img_url: typeof imageUrl === 'string' ? imageUrl : '',
        };
    }
    function publicUser(user) {
        return {
            id: user.id,
            name: user.handle,
            email: user.email,
            avatarUrl: user.img_url,
        };
    }
    function removeExpiredState(options) {
        const now = Date.now();
        for (const [id, handoff] of handoffs) {
            if (now - handoff.createdAt > FLOW_TTL_MS)
                handoffs.delete(id);
        }
        let sessionsChanged = false;
        let flowsChanged = false;
        for (const [flowId, flow] of pendingFlows) {
            if (now - flow.createdAt > FLOW_TTL_MS) {
                pendingFlows.delete(flowId);
                flowsChanged = true;
            }
        }
        if (flowsChanged)
            persistPendingFlows();
        for (const [sessionId, session] of sessions) {
            if (session.sessionExpiresAt <= now) {
                sessions.delete(sessionId);
                refreshes.delete(sessionId);
                sessionsChanged = true;
            }
        }
        if (sessionsChanged)
            persistSessions(options);
    }
    function normalizeReturnTo(value) {
        if (!value)
            return '/';
        if (value.length > 2_048
            || !value.startsWith('/')
            || value.startsWith('//')
            || value.includes('\\')
            || /[\u0000-\u001F\u007F]/.test(value)) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_RETURN_TO',
                message: 'returnTo 必须是本站内以单个 / 开头的相对路径。',
            });
        }
        let inspected = value;
        try {
            for (let index = 0; index < 3; index += 1) {
                const decoded = decodeURIComponent(inspected);
                if (decoded === inspected)
                    break;
                inspected = decoded;
            }
        }
        catch {
            throw new ApiError({
                status: 400,
                code: 'INVALID_RETURN_TO',
                message: 'returnTo 包含无效的 URL 编码。',
            });
        }
        if (inspected.startsWith('//')
            || inspected.startsWith('/\\')
            || inspected.includes('\\')
            || /[\u0000-\u001F\u007F]/.test(inspected)) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_RETURN_TO',
                message: 'returnTo 必须指向本站内的相对路径。',
            });
        }
        const parsed = new URL(value, LOCAL_REDIRECT_ORIGIN);
        if (parsed.origin !== LOCAL_REDIRECT_ORIGIN) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_RETURN_TO',
                message: 'returnTo 不能跳转到站外地址。',
            });
        }
        if (parsed.pathname === AUTH_PREFIX || parsed.pathname.startsWith(`${AUTH_PREFIX}/`)) {
            return '/';
        }
        parsed.searchParams.delete('figma_auth');
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    function returnToWithResult(returnTo, result) {
        const parsed = new URL(returnTo, LOCAL_REDIRECT_ORIGIN);
        parsed.searchParams.set('figma_auth', result);
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    function basicAuthorization(options) {
        return `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')}`;
    }
    async function readResponseBody(response, maxBytes) {
        let text;
        if (maxBytes === undefined) {
            text = await response.text();
        } else {
            const tooLarge = () => new ApiError({status:413,code:'FIGMA_NODE_TOO_LARGE',message:'Figma 图层数据过大，请选择较小的画板或图层。'});
            if (Number(response.headers.get('content-length')) > maxBytes) {
                await response.body?.cancel().catch(() => {});
                throw tooLarge();
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body || []) {
                size += chunk.byteLength;
                if (size > maxBytes) throw tooLarge();
                chunks.push(Buffer.from(chunk));
            }
            text = Buffer.concat(chunks, size).toString('utf8');
        }
        if (!text)
            return undefined;
        try {
            return JSON.parse(text);
        }
        catch {
            return text;
        }
    }
    function responseMessage(value) {
        if (typeof value === 'string' && value.trim())
            return value.trim();
        if (!isRecord(value))
            return null;
        for (const key of ['message', 'error_description', 'error', 'err']) {
            const message = value[key];
            if (typeof message === 'string' && message.trim())
                return message.trim();
        }
        return null;
    }
    function responseRetryAfterSeconds(response) {
        const raw = response.headers.get('Retry-After');
        if (!raw)
            return undefined;
        const seconds = Number(raw);
        if (Number.isFinite(seconds) && seconds >= 0)
            return Math.ceil(seconds);
        const date = Date.parse(raw);
        if (Number.isNaN(date))
            return undefined;
        return Math.max(0, Math.ceil((date - Date.now()) / 1000));
    }
    function normalizeTokenResponse(value) {
        if (!isRecord(value)) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_TOKEN_RESPONSE_INVALID',
                message: 'Figma 返回了无法识别的 OAuth token 响应。',
            });
        }
        const accessToken = value.access_token;
        const expiresInValue = value.expires_in;
        const expiresIn = typeof expiresInValue === 'number'
            ? expiresInValue
            : typeof expiresInValue === 'string'
                ? Number(expiresInValue)
                : Number.NaN;
        if (typeof accessToken !== 'string'
            || !accessToken
            || !Number.isFinite(expiresIn)
            || expiresIn <= 0) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_TOKEN_RESPONSE_INVALID',
                message: 'Figma 返回的 OAuth token 响应不完整。',
            });
        }
        return {
            accessToken,
            refreshToken: typeof value.refresh_token === 'string' && value.refresh_token
                ? value.refresh_token
                : undefined,
            expiresIn,
        };
    }
    async function exchangeCode(options, code, verifier) {
        const body = new URLSearchParams({
            redirect_uri: options.redirectUri,
            code,
            grant_type: 'authorization_code',
            code_verifier: verifier,
        });
        let tokenResponse;
        try {
            tokenResponse = await fetch(`${FIGMA_API_ORIGIN}/v1/oauth/token`, {
                method: 'POST',
                headers: {
                    Authorization: basicAuthorization(options),
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body,
            });
        }
        catch {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_TOKEN_EXCHANGE_UNAVAILABLE',
                message: '暂时无法连接 Figma OAuth token 服务。',
            });
        }
        const responseBody = await readResponseBody(tokenResponse);
        if (!tokenResponse.ok) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_TOKEN_EXCHANGE_FAILED',
                message: responseMessage(responseBody)
                    ?? `Figma OAuth code 交换失败（HTTP ${tokenResponse.status}）。`,
            });
        }
        return normalizeTokenResponse(responseBody);
    }
    async function requestRefreshedToken(options, refreshToken) {
        let refreshResponse;
        try {
            refreshResponse = await fetch(`${FIGMA_API_ORIGIN}/v1/oauth/refresh`, {
                method: 'POST',
                headers: {
                    Authorization: basicAuthorization(options),
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({
                    refresh_token: refreshToken,
                }),
            });
        }
        catch {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_TOKEN_REFRESH_UNAVAILABLE',
                message: '暂时无法连接 Figma OAuth refresh 服务。',
            });
        }
        const responseBody = await readResponseBody(refreshResponse);
        if (!refreshResponse.ok) {
            const retryAfterSeconds = responseRetryAfterSeconds(refreshResponse);
            if (refreshResponse.status === 400
                || refreshResponse.status === 401
                || refreshResponse.status === 403) {
                throw new ApiError({
                    status: 401,
                    code: 'FIGMA_SESSION_EXPIRED',
                    message: 'Figma 授权已失效，请重新连接账号。',
                    invalidatesSession: true,
                });
            }
            if (refreshResponse.status === 429) {
                throw new ApiError({
                    status: 429,
                    code: 'FIGMA_RATE_LIMITED',
                    message: 'Figma OAuth 刷新请求过于频繁，请稍后重试。',
                    retryAfterSeconds,
                });
            }
            throw new ApiError({
                status: 502,
                code: 'FIGMA_TOKEN_REFRESH_FAILED',
                message: responseMessage(responseBody)
                    ?? `Figma OAuth token 刷新失败（HTTP ${refreshResponse.status}）。`,
            });
        }
        return normalizeTokenResponse(responseBody);
    }
    async function refreshSession(options, sessionId, { force = false, tokenUsed, } = {}) {
        const current = sessions.get(sessionId);
        if (!current || current.sessionExpiresAt <= Date.now()) {
            throw new ApiError({
                status: 401,
                code: 'FIGMA_AUTH_REQUIRED',
                message: '请先授权 Figma 账号。',
                invalidatesSession: true,
            });
        }
        if (force && tokenUsed && current.accessToken !== tokenUsed) {
            return current;
        }
        if (!force && current.expiresAt - Date.now() > TOKEN_REFRESH_SKEW_MS) {
            return current;
        }
        if (!current.refreshToken) {
            throw new ApiError({
                status: 401,
                code: 'FIGMA_SESSION_EXPIRED',
                message: 'Figma OAuth 会话缺少 refresh token，请重新授权。',
                invalidatesSession: true,
            });
        }
        const activeRefresh = refreshes.get(sessionId);
        if (activeRefresh)
            return activeRefresh;
        const refreshPromise = requestRefreshedToken(options, current.refreshToken).then((token) => {
            const latest = sessions.get(sessionId);
            if (!latest) {
                throw new ApiError({
                    status: 401,
                    code: 'FIGMA_AUTH_REQUIRED',
                    message: 'Figma 会话已结束，请重新授权。',
                    invalidatesSession: true,
                });
            }
            const refreshed = {
                ...latest,
                accessToken: token.accessToken,
                refreshToken: token.refreshToken ?? latest.refreshToken,
                expiresAt: Date.now() + token.expiresIn * 1000,
            };
            sessions.set(sessionId, refreshed);
            persistSessions(options);
            return refreshed;
        });
        refreshes.set(sessionId, refreshPromise);
        try {
            return await refreshPromise;
        }
        finally {
            if (refreshes.get(sessionId) === refreshPromise) {
                refreshes.delete(sessionId);
            }
        }
    }
    async function fetchCurrentUser(accessToken) {
        let userResponse;
        try {
            userResponse = await fetch(`${FIGMA_API_ORIGIN}/v1/me`, {
                headers: { Authorization: `Bearer ${accessToken}` },
            });
        }
        catch {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_PROFILE_UNAVAILABLE',
                message: '暂时无法读取 Figma 账号信息。',
            });
        }
        const responseBody = await readResponseBody(userResponse);
        if (!userResponse.ok) {
            throw new ApiError({
                status: userResponse.status === 429 ? 429 : 502,
                code: userResponse.status === 429
                    ? 'FIGMA_RATE_LIMITED'
                    : 'FIGMA_PROFILE_FAILED',
                message: responseMessage(responseBody)
                    ?? `读取 Figma 账号信息失败（HTTP ${userResponse.status}）。`,
                retryAfterSeconds: responseRetryAfterSeconds(userResponse),
            });
        }
        return normalizeUser(responseBody);
    }
    function isInvalidTokenResponse(status, body) {
        if (status === 401)
            return true;
        if (status !== 403)
            return false;
        const message = responseMessage(body);
        return Boolean(message && /(invalid|expired|revoked).{0,24}token|token.{0,24}(invalid|expired|revoked)/i.test(message));
    }
    function upstreamError(response, body, fallbackContext) {
        const upstreamMessage = responseMessage(body);
        const retryAfterSeconds = responseRetryAfterSeconds(response);
        switch (response.status) {
            case 400:
                return new ApiError({
                    status: 400,
                    code: 'FIGMA_UPSTREAM_BAD_REQUEST',
                    message: upstreamMessage ?? `${fallbackContext}的请求参数无效。`,
                });
            case 401:
                return new ApiError({
                    status: 401,
                    code: 'FIGMA_SESSION_EXPIRED',
                    message: 'Figma 授权已失效，请重新连接账号。',
                    invalidatesSession: true,
                });
            case 403:
                return new ApiError({
                    status: 403,
                    code: 'FIGMA_ACCESS_DENIED',
                    message: upstreamMessage
                        ?? `当前 Figma 账号无权读取${fallbackContext}，或 OAuth scope 不足。`,
                });
            case 404:
                return new ApiError({
                    status: 404,
                    code: 'FIGMA_FILE_NOT_FOUND',
                    message: `${fallbackContext}不存在，或当前账号无法访问。`,
                });
            case 429:
                return new ApiError({
                    status: 429,
                    code: 'FIGMA_RATE_LIMITED',
                    message: 'Figma API 请求过于频繁，请稍后重试。',
                    retryAfterSeconds,
                });
            default:
                return new ApiError({
                    status: 502,
                    code: 'FIGMA_UPSTREAM_ERROR',
                    message: upstreamMessage
                        ?? `${fallbackContext}读取失败（Figma HTTP ${response.status}）。`,
                });
        }
    }
    async function fetchFigmaJson(options, sessionId, upstreamUrl, fallbackContext, {maxBytes,signal} = {}) {
        let session = await refreshSession(options, sessionId);
        let tokenUsed = session.accessToken;
        const request = async (accessToken) => {
            try {
                const response = await fetch(upstreamUrl, {
                    headers: {
                        Accept: 'application/json',
                        Authorization: `Bearer ${accessToken}`,
                    },
                    signal,
                });
                return {
                    response,
                    body: await readResponseBody(response, maxBytes),
                };
            }
            catch (error) {
                if (error instanceof ApiError) throw error;
                throw new ApiError({
                    status: 502,
                    code: 'FIGMA_UPSTREAM_UNAVAILABLE',
                    message: `暂时无法连接 Figma API 读取${fallbackContext}。`,
                });
            }
        };
        let result = await request(tokenUsed);
        if (!result.response.ok
            && isInvalidTokenResponse(result.response.status, result.body)) {
            session = await refreshSession(options, sessionId, {
                force: true,
                tokenUsed,
            });
            tokenUsed = session.accessToken;
            result = await request(tokenUsed);
        }
        if (!result.response.ok) {
            throw upstreamError(result.response, result.body, fallbackContext);
        }
        if (result.body === undefined) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_UPSTREAM_RESPONSE_INVALID',
                message: `Figma 返回的${fallbackContext}响应为空。`,
            });
        }
        return result.body;
    }
    function validateFileKey(value) {
        if (!SAFE_FILE_KEY.test(value)) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_FILE_KEY',
                message: 'Figma 文件 key 格式无效。',
            });
        }
        return value;
    }
    function fileKeyFromPath(pathname) {
        const prefix = `${AUTH_PREFIX}/files/`;
        const encodedKey = pathname.slice(prefix.length);
        if (!encodedKey || encodedKey.includes('/')) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_FILE_KEY',
                message: '请求路径中缺少有效的 Figma 文件 key。',
            });
        }
        try {
            return validateFileKey(decodeURIComponent(encodedKey));
        }
        catch (error) {
            if (error instanceof ApiError)
                throw error;
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_FILE_KEY',
                message: 'Figma 文件 key 包含无效的 URL 编码。',
            });
        }
    }
    function fileKeyFromFileSubpath(pathname, suffix) {
        const prefix = `${AUTH_PREFIX}/files/`;
        if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_FILE_KEY',
                message: '请求路径中缺少有效的 Figma 文件 key。',
            });
        }
        const encodedKey = pathname.slice(prefix.length, -suffix.length);
        if (!encodedKey || encodedKey.includes('/')) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_FILE_KEY',
                message: '请求路径中缺少有效的 Figma 文件 key。',
            });
        }
        try {
            return validateFileKey(decodeURIComponent(encodedKey));
        }
        catch (error) {
            if (error instanceof ApiError)
                throw error;
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_FILE_KEY',
                message: 'Figma 文件 key 包含无效的 URL 编码。',
            });
        }
    }
    function fileKeyFromImagesPath(pathname) {
        return fileKeyFromFileSubpath(pathname, '/images');
    }
    function singleQueryValue(searchParams, name) {
        const values = searchParams.getAll(name);
        if (values.length > 1) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_QUERY',
                message: `查询参数 ${name} 不能重复。`,
            });
        }
        return values[0];
    }
    function safeFileQuery(searchParams) {
        const allowed = new Set(['depth', 'ids', 'geometry']);
        for (const name of searchParams.keys()) {
            if (!allowed.has(name)) {
                throw new ApiError({
                    status: 400,
                    code: 'UNSUPPORTED_FIGMA_QUERY',
                    message: `不允许透传查询参数 ${name}。`,
                });
            }
        }
        const upstream = new URLSearchParams();
        const depth = singleQueryValue(searchParams, 'depth');
        if (depth !== undefined) {
            if (!/^[1-9]\d{0,2}$/.test(depth)) {
                throw new ApiError({
                    status: 400,
                    code: 'INVALID_FIGMA_DEPTH',
                    message: 'depth 必须是 1 到 999 的正整数。',
                });
            }
            upstream.set('depth', depth);
        }
        const ids = singleQueryValue(searchParams, 'ids');
        if (ids !== undefined) {
            const nodeIds = ids.split(',');
            if (!ids
                || ids.length > MAX_IDS_LENGTH
                || nodeIds.length > MAX_NODE_IDS
                || nodeIds.some((id) => !SAFE_NODE_ID.test(id))) {
                throw new ApiError({
                    status: 400,
                    code: 'INVALID_FIGMA_IDS',
                    message: `ids 必须是最多 ${MAX_NODE_IDS} 个合法 Figma node id 的逗号分隔列表。`,
                });
            }
            upstream.set('ids', ids);
        }
        const geometry = singleQueryValue(searchParams, 'geometry');
        if (geometry !== undefined) {
            if (geometry !== 'paths') {
                throw new ApiError({
                    status: 400,
                    code: 'INVALID_FIGMA_GEOMETRY',
                    message: 'geometry 仅允许设置为 paths。',
                });
            }
            upstream.set('geometry', geometry);
        }
        return upstream;
    }
    function parseNodeIdsQuery(searchParams, required) {
        const ids = singleQueryValue(searchParams, 'ids');
        if (ids === undefined) {
            if (!required)
                return undefined;
            throw new ApiError({
                status: 400,
                code: 'MISSING_FIGMA_IDS',
                message: '请通过 ids 提供至少一个 Figma node id。',
            });
        }
        const nodeIds = ids.split(',');
        if (!ids
            || ids.length > MAX_IDS_LENGTH
            || nodeIds.length > MAX_NODE_IDS
            || nodeIds.some((id) => !SAFE_NODE_ID.test(id))) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_IDS',
                message: `ids 必须是最多 ${MAX_NODE_IDS} 个合法 Figma node id 的逗号分隔列表。`,
            });
        }
        return ids;
    }
    function metadataKeys(searchParams) {
        for (const name of searchParams.keys()) {
            if (name !== 'keys') {
                throw new ApiError({
                    status: 400,
                    code: 'UNSUPPORTED_METADATA_QUERY',
                    message: `file-metadata 不支持查询参数 ${name}。`,
                });
            }
        }
        const raw = singleQueryValue(searchParams, 'keys');
        if (!raw) {
            throw new ApiError({
                status: 400,
                code: 'MISSING_FIGMA_FILE_KEYS',
                message: '请通过 keys=a,b 提供至少一个已知 Figma 文件 key。',
            });
        }
        const keys = [...new Set(raw.split(',').map((key) => key.trim()))];
        if (keys.length > MAX_METADATA_KEYS) {
            throw new ApiError({
                status: 400,
                code: 'TOO_MANY_FIGMA_FILE_KEYS',
                message: `一次最多读取 ${MAX_METADATA_KEYS} 个 Figma 文件的 metadata。`,
            });
        }
        for (const key of keys)
            validateFileKey(key);
        return keys;
    }
    function normalizeFileMetadata(key, value) {
        if (!isRecord(value) || !isRecord(value.file)) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_METADATA_RESPONSE_INVALID',
                message: `Figma 文件 ${key} 的 metadata 响应格式无效。`,
            });
        }
        const file = value.file;
        if (typeof file.name !== 'string' || !file.name) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_METADATA_RESPONSE_INVALID',
                message: `Figma 文件 ${key} 的 metadata 缺少名称。`,
            });
        }
        return {
            key,
            name: file.name,
            thumbnailUrl: typeof file.thumbnail_url === 'string' ? file.thumbnail_url : null,
            lastModified: typeof file.last_touched_at === 'string' ? file.last_touched_at : null,
            editorType: typeof file.editorType === 'string' ? file.editorType : null,
            url: typeof file.url === 'string' && file.url
                ? file.url
                : `https://www.figma.com/design/${encodeURIComponent(key)}`,
        };
    }
    function sessionCookie(sessionId, secureCookies) {
        return serializeCookie(SESSION_COOKIE, sessionId, {
            maxAge: SESSION_TTL_MS / 1000,
            secure: secureCookies,
        });
    }
    function clearedSessionCookie(secureCookies) {
        return serializeCookie(SESSION_COOKIE, '', {
            maxAge: 0,
            secure: secureCookies,
        });
    }
    function clearedFlowCookie(secureCookies) {
        return serializeCookie(FLOW_COOKIE, '', {
            maxAge: 0,
            secure: secureCookies,
        });
    }
    function sessionFromRequest(request) {
        const sessionId = parseCookies(request).get(SESSION_COOKIE);
        return {
            sessionId,
            session: sessionId ? sessions.get(sessionId) : undefined,
        };
    }
    function invalidateSessionForError(error, sessionId, response, secureCookies, options) {
        if (!(error instanceof ApiError) || !error.invalidatesSession)
            return;
        sessions.delete(sessionId);
        refreshes.delete(sessionId);
        persistSessions(options);
        response.setHeader('Set-Cookie', clearedSessionCookie(secureCookies));
    }
    async function authenticatedSession(request, response, options, secureCookies) {
        assertConfigured(options);
        const { sessionId, session } = sessionFromRequest(request);
        if (!sessionId || !session) {
            if (sessionId) {
                response.setHeader('Set-Cookie', clearedSessionCookie(secureCookies));
            }
            throw new ApiError({
                status: 401,
                code: 'FIGMA_AUTH_REQUIRED',
                message: '请先授权 Figma 账号。',
            });
        }
        try {
            return {
                sessionId,
                session: await refreshSession(options, sessionId),
            };
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
    }
    async function handleSessionRequest(request, response, options, secureCookies) {
        const { sessionId, session } = sessionFromRequest(request);
        if (!sessionId || !session) {
            if (sessionId) {
                response.setHeader('Set-Cookie', clearedSessionCookie(secureCookies));
            }
            sendJson(response, 200, {
                configured: configured(options),
                authenticated: false,
                user: null,
            });
            return;
        }
        try {
            const freshSession = await refreshSession(options, sessionId);
            sendJson(response, 200, {
                configured: configured(options),
                authenticated: true,
                user: publicUser(freshSession.user),
            });
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
    }
    function takePendingFlow(state, cookieState) {
        if (state) {
            const byState = pendingFlows.get(state);
            if (byState) {
                pendingFlows.delete(state);
                return byState;
            }
        }
        if (cookieState) {
            const byCookie = pendingFlows.get(cookieState);
            if (byCookie && (!state || valuesMatch(byCookie.state, state))) {
                pendingFlows.delete(cookieState);
                return byCookie;
            }
        }
        return undefined;
    }
    function figmaAuthorizeUrl(options, state, verifier) {
        const authorizeUrl = new URL('https://www.figma.com/oauth');
        authorizeUrl.searchParams.set('client_id', options.clientId);
        authorizeUrl.searchParams.set('redirect_uri', options.redirectUri);
        authorizeUrl.searchParams.set('scope', oauthScopes().join(' '));
        authorizeUrl.searchParams.set('state', state);
        authorizeUrl.searchParams.set('response_type', 'code');
        authorizeUrl.searchParams.set('code_challenge', hashForPkce(verifier));
        authorizeUrl.searchParams.set('code_challenge_method', 'S256');
        return authorizeUrl;
    }
    function figmaAccountPickerUrl(authorizeUrl) {
        const picker = new URL('https://www.figma.com/switch_user');
        picker.searchParams.set('cont', `${authorizeUrl.pathname}${authorizeUrl.search}`);
        return picker;
    }
    async function handleStartRequest(response, requestUrl, options, secureCookies) {
        const returnTo = normalizeReturnTo(requestUrl.searchParams.get('returnTo'));
        if (options.unconfiguredStartPage && !configured(options)) {
            const retryQuery = new URLSearchParams({ returnTo });
            for (const name of ['handoff', 'select_account', 'desktop']) {
                if (requestUrl.searchParams.get(name) === '1') retryQuery.set(name, '1');
            }
            const retryUrl = `${AUTH_PREFIX}/start?${retryQuery}`.replace(/&/g, '&amp;');
            response.statusCode = 503;
            setNoStore(response);
            response.setHeader('Content-Type', 'text/html; charset=utf-8');
            response.setHeader('Referrer-Policy', 'no-referrer');
            response.setHeader('X-Content-Type-Options', 'nosniff');
            response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
            response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>连接 Figma</title>
              <style>body{font:16px system-ui;padding:48px;color:#20242d}p{line-height:1.8}.retry{display:inline-block;margin-top:16px;padding:12px 20px;border-radius:10px;background:#2164ed;color:#fff;text-decoration:none}</style>
              <h2>Figma 连接暂不可用</h2><p>Astrix 的连接服务尚未就绪。请稍后重试，或联系应用维护者。</p>
              <a class="retry" href="${retryUrl}">重新连接 Figma</a></html>`);
            return;
        }
        assertConfigured(options);
        const state = randomUrlSafe(32);
        const verifier = randomUrlSafe(48);
        const handoffId = requestUrl.searchParams.get('handoff') === '1' ? randomUrlSafe(32) : undefined;
        pendingFlows.set(state, {
            state,
            verifier,
            returnTo,
            createdAt: Date.now(),
            ...(handoffId ? { handoffId } : {}),
        });
        persistPendingFlows();
        const authorizeUrl = figmaAuthorizeUrl(options, state, verifier);
        if (handoffId) {
            handoffs.set(handoffId, { createdAt: Date.now(), returnTo });
            response.setHeader('Set-Cookie', serializeCookie(HANDOFF_COOKIE, handoffId, {
                maxAge: FLOW_TTL_MS / 1000, secure: secureCookies,
            }));
            response.setHeader('Content-Type', 'text/html; charset=utf-8');
            response.setHeader('Cache-Control', 'no-store');
            response.setHeader('Referrer-Policy', 'no-referrer');
            const nonce = randomUrlSafe(24);
            response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`);
            const target = JSON.stringify((requestUrl.searchParams.get('select_account') === '1' ? figmaAccountPickerUrl(authorizeUrl) : authorizeUrl).toString()).replace(/</g, '\\u003c');
            response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>连接 Figma</title>
      <style>body{font:16px system-ui;padding:48px;color:#20242d}a{color:#2164ed}p{line-height:1.8}</style>
      <h2>请在浏览器中授权 Figma</h2><p id="status">请在系统浏览器确认权限。授权成功后，此窗口会自动关闭，应用将显示已连接。</p>
      <a id="authorize" target="_blank" rel="noreferrer">重新打开授权页</a>
      <script nonce="${nonce}">
        const link = document.getElementById('authorize'); link.href = ${target};
        window.open(link.href, '_blank');
        async function poll() {
          try {
            const response = await fetch('/api/auth/figma/handoff', {credentials:'same-origin',cache:'no-store'});
            const data = await response.json();
            if (data.redirect) { location.replace(data.redirect); return; }
            if (!response.ok) { document.getElementById('status').textContent = '授权已过期，请关闭此窗口并重新连接。'; return; }
          } catch {}
          setTimeout(poll, 1000);
        }
        poll();
      </script></html>`);
            return;
        }
        response.setHeader('Set-Cookie', serializeCookie(FLOW_COOKIE, state, {
            maxAge: FLOW_TTL_MS / 1000,
            secure: secureCookies,
        }));
        redirect(response, (requestUrl.searchParams.get('select_account') !== '1' && (options.accountPickerByDefault === false || requestUrl.searchParams.get('direct') === '1')
            ? authorizeUrl : figmaAccountPickerUrl(authorizeUrl)).toString());
    }
    async function handleCallbackRequest(request, response, requestUrl, options, secureCookies) {
        assertConfigured(options);
        const cookieState = parseCookies(request).get(FLOW_COOKIE);
        const code = requestUrl.searchParams.get('code');
        const state = requestUrl.searchParams.get('state');
        const oauthError = requestUrl.searchParams.get('error');
        const flow = takePendingFlow(state, cookieState);
        persistPendingFlows();
        const returnTo = flow?.returnTo ?? '/';
        const finishHandoff = (result, sessionId) => {
            const handoff = flow?.handoffId ? handoffs.get(flow.handoffId) : undefined;
            if (handoff)
                Object.assign(handoff, { result, sessionId });
        };
        response.setHeader('Set-Cookie', clearedFlowCookie(secureCookies));
        if (oauthError) {
            finishHandoff('access_denied');
            redirect(response, returnToWithResult(returnTo, 'access_denied'));
            return;
        }
        if (!flow || !code || !state || !valuesMatch(flow.state, state)) {
            finishHandoff('invalid_state');
            redirect(response, returnToWithResult(returnTo, 'invalid_state'));
            return;
        }
        try {
            const token = await exchangeCode(options, code, flow.verifier);
            const user = await fetchCurrentUser(token.accessToken);
            const previousSessionId = parseCookies(request).get(SESSION_COOKIE);
            if (previousSessionId) {
                sessions.delete(previousSessionId);
                refreshes.delete(previousSessionId);
            }
            const sessionId = randomUrlSafe(32);
            sessions.set(sessionId, {
                accessToken: token.accessToken,
                refreshToken: token.refreshToken,
                expiresAt: Date.now() + token.expiresIn * 1000,
                sessionExpiresAt: Date.now() + SESSION_TTL_MS,
                user,
            });
            persistSessions(options);
            finishHandoff('connected', sessionId);
            response.setHeader('Set-Cookie', [
                clearedFlowCookie(secureCookies),
                sessionCookie(sessionId, secureCookies),
            ]);
            redirect(response, returnToWithResult(flow.returnTo, 'connected'));
        }
        catch (error) {
            finishHandoff('exchange_failed');
            console.error('Figma OAuth callback failed.');
            redirect(response, returnToWithResult(flow.returnTo, 'exchange_failed'));
        }
    }
    async function handleFileRequest(request, response, requestUrl, options, secureCookies) {
        const key = fileKeyFromPath(requestUrl.pathname);
        const query = safeFileQuery(requestUrl.searchParams);
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        const upstreamUrl = new URL(`/v1/files/${encodeURIComponent(key)}`, FIGMA_API_ORIGIN);
        upstreamUrl.search = query.toString();
        let file;
        try {
            file = await fetchFigmaJson(options, sessionId, upstreamUrl, `Figma 文件 ${key}`);
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
        if (!isRecord(file)) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_FILE_RESPONSE_INVALID',
                message: `Figma 文件 ${key} 的响应格式无效。`,
            });
        }
        sendJson(response, 200, file);
    }
    async function handleFileImagesRequest(request, response, requestUrl, options, secureCookies) {
        if ([...requestUrl.searchParams.keys()].length > 0) {
            throw new ApiError({
                status: 400,
                code: 'UNSUPPORTED_FIGMA_QUERY',
                message: 'Figma 图片引用接口不接受查询参数。',
            });
        }
        const key = fileKeyFromImagesPath(requestUrl.pathname);
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        let images;
        try {
            images = await fetchFigmaJson(options, sessionId, new URL(`/v1/files/${encodeURIComponent(key)}/images`, FIGMA_API_ORIGIN), `Figma 文件 ${key} 的图片引用`);
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
        const directImages = isRecord(images) && isRecord(images.images)
            ? images.images
            : null;
        const nestedImages = isRecord(images)
            && isRecord(images.meta)
            && isRecord(images.meta.images)
            ? images.meta.images
            : null;
        const hasEmptyImageMap = isRecord(images)
            && (images.images === null
                || (isRecord(images.meta) && images.meta.images === null));
        const imageMap = directImages ?? nestedImages ?? (hasEmptyImageMap ? {} : null);
        if (!imageMap) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_IMAGES_RESPONSE_INVALID',
                message: `Figma 文件 ${key} 的图片引用响应格式无效。`,
            });
        }
        sendJson(response, 200, { images: imageMap });
    }
    function safeNodesQuery(searchParams) {
        const allowed = new Set(['ids', 'depth', 'geometry']);
        for (const name of searchParams.keys()) {
            if (!allowed.has(name)) {
                throw new ApiError({
                    status: 400,
                    code: 'UNSUPPORTED_FIGMA_QUERY',
                    message: `不允许透传查询参数 ${name}。`,
                });
            }
        }
        const upstream = new URLSearchParams();
        upstream.set('ids', parseNodeIdsQuery(searchParams, true) ?? '');
        const depth = singleQueryValue(searchParams, 'depth');
        if (depth !== undefined) {
            if (!/^[1-9]\d{0,2}$/.test(depth)) {
                throw new ApiError({
                    status: 400,
                    code: 'INVALID_FIGMA_DEPTH',
                    message: 'depth 必须是 1 到 999 的正整数。',
                });
            }
            upstream.set('depth', depth);
        }
        const geometry = singleQueryValue(searchParams, 'geometry');
        if (geometry !== undefined) {
            if (geometry !== 'paths') {
                throw new ApiError({
                    status: 400,
                    code: 'INVALID_FIGMA_GEOMETRY',
                    message: 'geometry 仅允许设置为 paths。',
                });
            }
            upstream.set('geometry', geometry);
        }
        return upstream;
    }
    function safeRendersQuery(searchParams) {
        const allowed = new Set(['ids', 'format', 'scale']);
        for (const name of searchParams.keys()) {
            if (!allowed.has(name)) {
                throw new ApiError({
                    status: 400,
                    code: 'UNSUPPORTED_FIGMA_QUERY',
                    message: `不允许透传查询参数 ${name}。`,
                });
            }
        }
        const upstream = new URLSearchParams();
        upstream.set('ids', parseNodeIdsQuery(searchParams, true) ?? '');
        const format = singleQueryValue(searchParams, 'format') ?? 'png';
        if (format !== 'png' && format !== 'jpg') {
            throw new ApiError({
                status: 400,
                code: 'INVALID_FIGMA_RENDER_FORMAT',
                message: '图层预览仅支持 png 或 jpg。',
            });
        }
        upstream.set('format', format);
        const scale = singleQueryValue(searchParams, 'scale');
        if (scale !== undefined) {
            const numeric = Number(scale);
            if (!Number.isFinite(numeric) || numeric < 0.01 || numeric > 4) {
                throw new ApiError({
                    status: 400,
                    code: 'INVALID_FIGMA_RENDER_SCALE',
                    message: 'scale 必须是 0.01 到 4 之间的数字。',
                });
            }
            upstream.set('scale', String(numeric));
        }
        return upstream;
    }
    async function handleFileNodesRequest(request, response, requestUrl, options, secureCookies) {
        const key = fileKeyFromFileSubpath(requestUrl.pathname, '/nodes');
        const query = safeNodesQuery(requestUrl.searchParams);
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        const upstreamUrl = new URL(`/v1/files/${encodeURIComponent(key)}/nodes`, FIGMA_API_ORIGIN);
        upstreamUrl.search = query.toString();
        let payload;
        try {
            payload = await fetchFigmaJson(options, sessionId, upstreamUrl, `Figma 文件 ${key} 的图层`);
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
        if (!isRecord(payload) || !isRecord(payload.nodes)) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_NODES_RESPONSE_INVALID',
                message: `Figma 文件 ${key} 的图层响应格式无效。`,
            });
        }
        const nodes = {};
        for (const [nodeId, entry] of Object.entries(payload.nodes)) {
            if (isRecord(entry) && isRecord(entry.document)) {
                nodes[nodeId] = { document: entry.document };
            }
        }
        sendJson(response, 200, {
            name: typeof payload.name === 'string' ? payload.name : '',
            nodes,
        });
    }
    async function handleFileRendersRequest(request, response, requestUrl, options, secureCookies) {
        const key = fileKeyFromFileSubpath(requestUrl.pathname, '/renders');
        const query = safeRendersQuery(requestUrl.searchParams);
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        const upstreamUrl = new URL(`/v1/images/${encodeURIComponent(key)}`, FIGMA_API_ORIGIN);
        upstreamUrl.search = query.toString();
        let payload;
        try {
            payload = await fetchFigmaJson(options, sessionId, upstreamUrl, `Figma 文件 ${key} 的图层预览`);
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
        if (!isRecord(payload) || !isRecord(payload.images)) {
            throw new ApiError({
                status: 502,
                code: 'FIGMA_RENDER_RESPONSE_INVALID',
                message: `Figma 文件 ${key} 的图层预览响应格式无效。`,
            });
        }
        sendJson(response, 200, { images: payload.images });
    }
    async function handleMetadataRequest(request, response, requestUrl, options, secureCookies) {
        const keys = metadataKeys(requestUrl.searchParams);
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        const results = await Promise.all(keys.map(async (key) => {
            try {
                const metadata = await fetchFigmaJson(options, sessionId, new URL(`/v1/files/${encodeURIComponent(key)}/meta`, FIGMA_API_ORIGIN), `Figma 文件 ${key} 的 metadata`);
                return {
                    ok: true,
                    file: normalizeFileMetadata(key, metadata),
                };
            }
            catch (error) {
                if (error instanceof ApiError && error.invalidatesSession) {
                    invalidateSessionForError(error, sessionId, response, secureCookies, options);
                    throw error;
                }
                const apiError = error instanceof ApiError
                    ? error
                    : new ApiError({
                        status: 500,
                        code: 'INTERNAL_ERROR',
                        message: '读取 metadata 时发生了未预期的错误。',
                    });
                return {
                    ok: false,
                    error: {
                        key,
                        status: apiError.status,
                        error: apiError.code,
                        message: apiError.message,
                        ...(apiError.retryAfterSeconds === undefined
                            ? {}
                            : { retryAfterSeconds: apiError.retryAfterSeconds }),
                    },
                };
            }
        }));
        const files = results.flatMap((result) => result.ok ? [result.file] : []);
        const errors = results.flatMap((result) => result.ok ? [] : [result.error]);
        sendJson(response, errors.length > 0 ? 207 : 200, {
            files,
            errors,
        });
    }

    // Stored discovery URLs carry no remote metadata. Remote cards must use
    // this request's verified account and OAuth session.
    function catalogURL(value) {
        let url;
        try { url = new URL(typeof value === 'string' ? value.trim() : ''); } catch {}
        const file=url&&parseFigmaFilePath(url.pathname);
        if (!url || url.protocol !== 'https:' || !['www.figma.com','figma.com'].includes(url.hostname) || url.username || url.password || url.port || value.length > 4096 || !file)
            throw new ApiError({status:400,code:'INVALID_FIGMA_URL',message:'请输入官方 Figma 文件链接。'});
        canonicalizeFigmaTargetParameters(url);
        const canonical=new URL(file.isBranch?url.pathname:`/${file.kind}/${file.fileKey}`,'https://www.figma.com');
        for(const key of ['node-id','page-id','mode','viewport','scaling','content-scaling','hide-ui']) {
            const value=url.searchParams.get(key);
            if(value!==null&&value.length<=300&&!/[\u0000-\u001f\u007f]/.test(value))canonical.searchParams.set(key,value);
        }
        return {key:file.fileKey,url:canonical.href};
    }
    function catalogSource(value) {
        let url;
        try { url = new URL(typeof value === 'string' ? value.trim() : ''); } catch {}
        const folder = url?.pathname.match(/\/(?:project|folder)\/(\d{5,32})(?:\/|$)/);
        const team = url?.pathname.match(/\/team\/(\d{5,32})(?:\/|$)/);
        if (!url || url.protocol !== 'https:' || !['www.figma.com','figma.com'].includes(url.hostname) || url.username || url.password || url.port || value.length > 4096 || !folder && !team)
            throw new ApiError({status:400,code:'INVALID_FIGMA_SOURCE',message:'请输入官方 Figma 团队或文件夹链接。'});
        const kind=folder?'folder':'team', id=(folder||team)[1];
        return {kind,id,url:kind==='folder'?`https://www.figma.com/project/${id}`:`https://www.figma.com/files/team/${id}`};
    }
    function catalogPath(accountId) {
        return resolveDesignStudioDataPath('figma-catalog/'+createHash('sha256').update(accountId).digest('hex')+'.json');
    }
    function readCatalog(accountId) {
        try {
            const value=JSON.parse(readFileSync(catalogPath(accountId),'utf8'));
            if(value.version!==1||value.accountId!==accountId)throw Error('Invalid catalog');
            return {files:(Array.isArray(value.files)?value.files:[]).slice(0,MAX_SYNC_FILES).flatMap(item=>{try{return [{...catalogURL(item.url),source:['workspace','team'].includes(item.source)?item.source:'saved'}];}catch{return [];}}),
                sources:(Array.isArray(value.sources)?value.sources:[]).slice(0,20).flatMap(item=>{try{return [catalogSource(item.url)];}catch{return [];}})};
        } catch { return {files:[],sources:[]}; }
    }
    function writeCatalog(accountId,record) {
        const file=catalogPath(accountId), temporary=file+'.'+process.pid+'.'+randomUrlSafe(6)+'.tmp';
        mkdirSync(dirname(file),{recursive:true,mode:0o700});
        writeFileSync(temporary,JSON.stringify({version:1,accountId,...record})+'\n',{encoding:'utf8',flag:'wx',mode:0o600});
        renameSync(temporary,file);
    }
    function assertCatalogOrigin(request) {
        if(!options.allowedOrigin)return;
        const expected=new URL(options.allowedOrigin);
        if(request.headers.host!==expected.host||request.headers.origin&&request.headers.origin!==expected.origin)
            throw new ApiError({status:403,code:'CATALOG_ORIGIN_DENIED',message:'Figma 目录仅允许当前应用访问。'});
    }
    async function catalogContext(request,response) {
        assertCatalogOrigin(request);
        const {sessionId,session}=await authenticatedSession(request,response,options,secureCookies);
        return {sessionId,accountId:String(session.user.id),account:{id:String(session.user.id),name:session.user.handle}};
    }
    function assertCatalogLive(context,response) {
        const current=sessions.get(context.sessionId);
        if(!current||String(current.user.id)!==context.accountId) {
            response.setHeader('Set-Cookie',clearedSessionCookie(secureCookies));
            throw new ApiError({status:401,code:'FIGMA_AUTH_REQUIRED',message:'Figma 会话已结束，请重新授权。'});
        }
    }
    function catalogFailure(error) {
        const status=error instanceof ApiError?error.status:502;
        const messages={400:'Figma 文件链接无效。',401:'Figma 授权已失效，请重新连接账号。',403:'当前账号或授权无法读取此 Figma 资源。',404:'Figma 资源不存在或当前账号不可访问。',413:'Figma 图层数据过大，请选择较小的画板或图层。',429:'Figma 请求达到频率限制，请稍后重试。'};
        return new ApiError({status,code:error instanceof ApiError?error.code:'FIGMA_CATALOG_UNAVAILABLE',message:messages[status]||'暂时无法读取 Figma 文件，请稍后重试。',
            retryAfterSeconds:error instanceof ApiError?error.retryAfterSeconds:undefined,invalidatesSession:error instanceof ApiError&&error.invalidatesSession});
    }
    async function catalogFetch(context,response,pathname,requestOptions) {
        const remaining=Math.ceil(((catalogBackoff.get(context.accountId)||0)-Date.now())/1000);
        if(remaining>0)throw new ApiError({status:429,code:'FIGMA_RATE_LIMITED',message:'Figma 请求达到频率限制，请稍后重试。',retryAfterSeconds:remaining});
        try { return await fetchFigmaJson(options,context.sessionId,new URL(pathname,FIGMA_API_ORIGIN),'文件目录',requestOptions); }
        catch(error) {
            invalidateSessionForError(error,context.sessionId,response,secureCookies,options);
            if(error.status===429)catalogBackoff.set(context.accountId,Date.now()+Math.max(1,error.retryAfterSeconds||60)*1000);
            throw catalogFailure(error);
        }
    }
    const catalogFileCacheKey=(context,key)=>JSON.stringify([context.sessionId,context.accountId,key]);
    function rememberCatalogFile(cacheKey,metadata) {
        recentCatalogFiles.delete(cacheKey);
        if(recentCatalogFiles.size>=MAX_SYNC_FILES*4)recentCatalogFiles.delete(recentCatalogFiles.keys().next().value);
        recentCatalogFiles.set(cacheKey,{metadata,expiresAt:Date.now()+RECENT_CATALOG_VERIFICATION_MS});
    }
    function cachedCatalogFile(context,candidate,{includeBinding=false}={}) {
        const recent=recentCatalogFiles.get(catalogFileCacheKey(context,candidate.key));
        if(recent&&!recent.metadata)return null;
        if(recent?.expiresAt>Date.now()) {
            return {...recent.metadata,url:candidate.url,accountId:context.accountId,source:candidate.source,projectId:candidate.projectId};
        }
        if(includeBinding&&candidate.localName) {
            return {key:candidate.key,url:candidate.url,name:candidate.localName,accountId:context.accountId,source:candidate.source,projectId:candidate.projectId,localOnly:true};
        }
        return null;
    }
    async function verifiedCatalogFile(context,response,value,source='saved') {
        const candidate=catalogURL(value),cacheKey=catalogFileCacheKey(context,candidate.key);
        let metadata;
        try{
            metadata=normalizeFileMetadata(candidate.key,await catalogFetch(context,response,`/v1/files/${encodeURIComponent(candidate.key)}/meta`));
        }catch(error){
            if([401,403,404].includes(error.status))rememberCatalogFile(cacheKey,null);
            throw error;
        }
        assertCatalogLive(context,response);
        rememberCatalogFile(cacheKey,metadata);
        // The URL is canonical and not copied from untrusted metadata fields.
        return {...metadata,url:candidate.url,accountId:context.accountId,source};
    }
    function saveCatalogFiles(accountId,files) {
        const current=readCatalog(accountId),byKey=new Map(current.files.map(file=>[file.key,file]));
        for(const file of files){byKey.delete(file.key);byKey.set(file.key,{key:file.key,url:file.url,source:file.source});}
        writeCatalog(accountId,{...current,files:[...byKey.values()].slice(-MAX_SYNC_FILES)});
    }
    async function resolveCatalogFile(request,response,value,{reuseRecent=false}={}) {
        const context=await catalogContext(request,response);
        const candidate=catalogURL(value);
        // The desktop card's click may immediately follow catalog verification.
        // The same live OAuth session is still required, and the native editor
        // separately checks access when opening the real Figma file.
        assertCatalogLive(context,response);
        const file=(reuseRecent&&cachedCatalogFile(context,{...candidate,source:'saved'}))||await verifiedCatalogFile(context,response,candidate.url);
        saveCatalogFiles(context.accountId,[file]);
        return {accountId:context.accountId,file};
    }
    function catalogNodeKey(fileKey,nodeId) {
        const key = validateFileKey(typeof fileKey === 'string' ? fileKey : '');
        if (!nodeId || normalizeFigmaNodeId(nodeId) !== nodeId) {
            throw new ApiError({ status: 400, code: 'INVALID_FIGMA_IDS', message: '需要一个明确的 Figma 图层 ID。' });
        }
        return key;
    }
    async function authorizedCatalogNode(request,response,expectedAccountId,signal) {
        const context = await catalogContext(request, response);
        signal?.throwIfAborted();
        if (expectedAccountId != null && context.accountId !== String(expectedAccountId)) {
            throw new ApiError({ status: 403, code: 'FIGMA_PROJECT_ACCOUNT_MISMATCH', message: '当前 Figma 文件读取授权与项目绑定账号不一致。' });
        }
        return context;
    }
    async function readCatalogNode(context,response,key,nodeId,{fullNode,allowPage,signal}={}) {
        const query = safeNodesQuery(new URLSearchParams({ids:nodeId,...(fullNode?{geometry:'paths'}:{depth:'1'})}));
        const requestOptions=fullNode?{maxBytes:5*1024*1024,signal}:signal?{maxBytes:1024*1024,signal}:undefined;
        const payload = await catalogFetch(context, response, `/v1/files/${encodeURIComponent(key)}/nodes?${query}`,requestOptions);
        signal?.throwIfAborted();
        assertCatalogLive(context, response);
        const nodes = payload?.nodes;
        const node = isRecord(nodes) && Object.hasOwn(nodes, nodeId) ? nodes[nodeId]?.document : null;
        if (!isRecord(node) || node.id !== nodeId || typeof node.type !== 'string' ||
            !node.type || node.type === 'DOCUMENT') {
            return null;
        }
        if (allowPage) {
            if (fullNode || normalizeFigmaPageId(nodeId) !== nodeId || !['CANVAS','PAGE'].includes(node.type)) return null;
            return {id:nodeId,type:'PAGE',name:typeof node.name==='string'?node.name.slice(0,200):''};
        }
        if (['CANVAS','PAGE'].includes(node.type)) return null;
        if (fullNode) return node;
        return {
            id: nodeId,
            name: typeof node.name === 'string' ? node.name.slice(0, 200) : '',
            type: node.type,
            ...(node.type === 'TEXT' && typeof node.characters === 'string' ? { characters: node.characters.slice(0, 4000) } : {}),
        };
    }
    async function resolveFileNode(request,response,fileKey,nodeId,{expectedAccountId,fullNode=false,allowPage=false,signal}={}) {
        const key=catalogNodeKey(fileKey,nodeId);
        const context=await authorizedCatalogNode(request,response,expectedAccountId,signal);
        return readCatalogNode(context,response,key,nodeId,{fullNode,allowPage,signal});
    }
    async function resolveFileAsset(request,response,fileKey,nodeId,format,{expectedAccountId,signal}={}) {
        const key=catalogNodeKey(fileKey,nodeId);
        figmaExportContentType(format);
        const context=await authorizedCatalogNode(request,response,expectedAccountId,signal);
        const node=await readCatalogNode(context,response,key,nodeId,{signal});
        if(!node)return null;
        const query=new URLSearchParams({ids:nodeId,format:format.toLowerCase()});
        const payload=await catalogFetch(context,response,`/v1/images/${encodeURIComponent(key)}?${query}`,{maxBytes:64*1024,signal});
        signal?.throwIfAborted();
        assertCatalogLive(context,response);
        if(!isRecord(payload?.images)||!Object.hasOwn(payload.images,nodeId))
            throw new ApiError({status:502,code:'FIGMA_RENDER_RESPONSE_INVALID',message:'Figma 没有返回所选图层的渲染结果。'});
        const src=payload.images[nodeId];
        if(src===null)return null;
        const bytes=await downloadFigmaAsset(src,format,signal);
        assertCatalogLive(context,response);
        return {nodeId,format,bytes,name:node.name};
    }
    function catalogError(error,extra={}) {
        const safe=catalogFailure(error);
        return {...extra,status:safe.status,error:safe.code,message:safe.message,...(safe.retryAfterSeconds===undefined?{}:{retryAfterSeconds:safe.retryAfterSeconds}),
            ...(/^(team|folder):/.test(extra.source||'')&&safe.status===403?{action:'reauthorize-library',documentationUrl:'https://developers.figma.com/docs/rest-api/folders-endpoints/',message:'团队文件列表需要 folders:read（旧接口为 projects:read）以及支持该接口的 OAuth 应用。当前授权未增加此权限。'}:{})};
    }
    async function sourcePayload(context,response,source,operation) {
        const v2=source.kind==='team'?`/v2/teams/${source.id}/folders`:`/v2/folders/${source.id}/${operation}`;
        try{return await catalogFetch(context,response,v2);}
        catch(error){
            // A pre-existing projects:read grant may still use the v1 API.
            // Authentication and rate-limit failures never trigger another API.
            if(error.status!==403||operation==='folders'&&source.kind!=='team')throw error;
            return catalogFetch(context,response,source.kind==='team'?`/v1/teams/${source.id}/projects`:`/v1/projects/${source.id}/files`);
        }
    }
    async function sourceCandidates(context,response,sources,errors) {
        const files=[],queue=[...sources],visited=new Set();let folders=0,truncated=false;
        while(queue.length&&files.length<MAX_SYNC_FILES&&folders<40) {
            const source=queue.shift(),identity=source.kind+':'+source.id;
            if(visited.has(identity))continue;visited.add(identity);folders++;
            try {
                const payload=await sourcePayload(context,response,source,source.kind==='team'?'folders':'files');
                if(source.kind==='team') {
                    const children=payload.folders||payload.projects;
                    if(!Array.isArray(children))throw Error('Invalid folders');
                    for(const folder of children) {
                        if(queue.length+folders>=40){truncated=true;break;}
                        if(SAFE_PROJECT_ID.test(String(folder?.id||'')))queue.push({kind:'folder',id:String(folder.id),url:`https://www.figma.com/project/${folder.id}`});
                    }
                } else {
                    if(!Array.isArray(payload.files))throw Error('Invalid files');
                    for(const file of payload.files) {
                        if(files.length>=MAX_SYNC_FILES)break;
                        if(/^[A-Za-z0-9_-]{1,128}$/.test(String(file?.key||'')))files.push({url:'https://www.figma.com/design/'+file.key,source:'team'});
                    }
                    try {
                        const children=await sourcePayload(context,response,source,'folders');
                        if(!Array.isArray(children.folders))throw Error('Invalid subfolders');
                        for(const folder of children.folders) {
                            if(queue.length+folders>=40){truncated=true;break;}
                            if(SAFE_PROJECT_ID.test(String(folder?.id||'')))queue.push({kind:'folder',id:String(folder.id),url:`https://www.figma.com/project/${folder.id}`});
                        }
                    }catch(error){if(error.invalidatesSession||error.status===401)throw error;errors.push(catalogError(error,{source:identity}));if(error.status===429)return {files,truncated:true};}
                }
            }catch(error){if(error.invalidatesSession||error.status===401)throw error;errors.push(catalogError(error,{source:identity}));if(error.status===429)break;}
        }
        return {files:files.slice(0,MAX_SYNC_FILES),truncated:truncated||queue.length>0||files.length>=MAX_SYNC_FILES};
    }
    async function handleCatalogRequest(request,response,requestUrl) {
        const context=await catalogContext(request,response),stored=readCatalog(context.accountId),errors=[];
        const cacheOnly=requestUrl.searchParams.get('cached')==='1';
        const includeTeam=!cacheOnly&&requestUrl.searchParams.get('team')==='1';
        const sources=[...stored.sources];
        for(const id of readConfiguredTeamIds(options))if(!sources.some(source=>source.kind==='team'&&source.id===id))sources.push({kind:'team',id,url:`https://www.figma.com/files/team/${id}`});
        let candidates=[...stored.files],truncated=false;
        if(catalogCandidates)try {
            const discovered=await catalogCandidates({accountId:context.accountId});
            for(const item of Array.isArray(discovered)?discovered.slice(0,MAX_SYNC_FILES*2):[]) {
                if(item?.accountId!==undefined&&String(item.accountId)!==context.accountId)continue;
                try{
                    const localName=item.accountId===context.accountId&&typeof item.localName==='string'?item.localName.trim().slice(0,128):'';
                    candidates.push({...catalogURL(item.url),source:'workspace',projectId:item.projectId,localName});
                }catch{}
            }
        }catch{errors.push(catalogError(null,{source:'workspace'}));}
        if(includeTeam) {
            const discovered=await sourceCandidates(context,response,sources,errors);candidates.push(...discovered.files);truncated=discovered.truncated;
        }
        const byKey=new Map();
        for(const file of candidates) {
            const key=file.key||catalogURL(file.url).key,existing=byKey.get(key);
            if(!existing)byKey.set(key,{...file,key});
            else if(file.localName&&!existing.localName||existing.projectId===undefined&&file.projectId!==undefined)
                Object.assign(existing,{projectId:file.projectId,localName:file.localName});
        }
        const unique=[...byKey.values()];
        truncated ||= unique.length>MAX_SYNC_FILES;
        const bounded=unique.slice(0,MAX_SYNC_FILES);
        if(cacheOnly) {
            const files=bounded.flatMap(candidate=>cachedCatalogFile(context,candidate,{includeBinding:true})??[]);
            const check=catalogChecks.get(context.sessionId),refreshAfterMs=Math.max(0,(check?.expiresAt??0)-Date.now());
            const shownErrors=refreshAfterMs>0?check.errors:errors;
            assertCatalogLive(context,response);
            return sendJson(response,shownErrors.length?207:200,{account:context.account,files,sources,errors:shownErrors,
                partial:truncated||files.length<bounded.length||files.some(file=>file.localOnly)||shownErrors.length>0,
                team:{configured:sources.length>0,enabled:false},discovery:'known-files',refreshAfterMs});
        }
        const files=[];
        const checkedAt=Date.now();
        for(const candidate of bounded) {
            if(response.destroyed)return;
            if(errors.some(error=>error.status===429)){truncated=true;break;}
            try {
                const file=await verifiedCatalogFile(context,response,candidate.url,candidate.source);
                if(candidate.projectId!==undefined)file.projectId=candidate.projectId;
                files.push(file);
            }catch(error){if(error.invalidatesSession||error.status===401)throw error;errors.push(catalogError(error,candidate.source==='workspace'?{source:'workspace'}:{key:candidate.key||catalogURL(candidate.url).key}));if(error.status===429){truncated=true;break;}}
        }
        assertCatalogLive(context,response);
        if(files.length)saveCatalogFiles(context.accountId,files);
        const rateLimit=errors.find(error=>error.status===429);
        if(rateLimit&&!includeTeam) {
            const known=new Set(files.map(file=>file.key));
            for(const candidate of bounded) {
                if(known.has(candidate.key))continue;
                const file=cachedCatalogFile(context,candidate,{includeBinding:true});
                if(file)files.push(file);
            }
        }
        if(!includeTeam) {
            catalogChecks.delete(context.sessionId);
            if(catalogChecks.size>=MAX_SYNC_FILES)catalogChecks.delete(catalogChecks.keys().next().value);
            catalogChecks.set(context.sessionId,{expiresAt:checkedAt+RECENT_CATALOG_VERIFICATION_MS,errors});
        }
        if(rateLimit?.retryAfterSeconds)response.setHeader('Retry-After',String(rateLimit.retryAfterSeconds));
        sendJson(response,errors.length?207:200,{account:context.account,files,partial:errors.length>0||truncated,errors,truncated,sources,
            team:{configured:sources.length>0,enabled:includeTeam},discovery:'known-files'});
    }
    async function handleCatalogFiles(request,response) {
        if(!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type']||''))throw new ApiError({status:415,code:'JSON_REQUIRED',message:'请使用 JSON 提交 Figma 文件链接。'});
        const context=await catalogContext(request,response),body=await readJsonBody(request);
        const file=await verifiedCatalogFile(context,response,body?.url);
        saveCatalogFiles(context.accountId,[file]);
        sendJson(response,201,{account:context.account,file});
    }
    async function handleCatalogSource(request,response) {
        if(!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type']||''))throw new ApiError({status:415,code:'JSON_REQUIRED',message:'请使用 JSON 提交 Figma 团队链接。'});
        const context=await catalogContext(request,response),body=await readJsonBody(request),source=catalogSource(body?.url),stored=readCatalog(context.accountId);
        if(!stored.sources.some(item=>item.kind===source.kind&&item.id===source.id))stored.sources.push(source);
        if(stored.sources.length>20)throw new ApiError({status:400,code:'CATALOG_SOURCE_LIMIT',message:'最多保存 20 个 Figma 团队或文件夹。'});
        writeCatalog(context.accountId,stored);sendJson(response,201,{account:context.account,source});
    }
    function teamIdFromProjectsPath(pathname) {
        const match = pathname.match(new RegExp(`^${AUTH_PREFIX}/teams/([^/]+)/projects$`));
        const teamId = match?.[1] ?? '';
        if (!SAFE_TEAM_ID.test(teamId)) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_TEAM_ID',
                message: 'team_id 格式无效。请从 Figma team URL 复制纯数字 ID。',
            });
        }
        return teamId;
    }
    function projectIdFromFilesPath(pathname) {
        const match = pathname.match(new RegExp(`^${AUTH_PREFIX}/projects/([^/]+)/files$`));
        const projectId = match?.[1] ?? '';
        if (!SAFE_PROJECT_ID.test(projectId)) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_PROJECT_ID',
                message: 'project_id 格式无效。',
            });
        }
        return projectId;
    }
    async function handleTeamProjectsRequest(request, response, requestUrl, options, secureCookies) {
        const teamId = teamIdFromProjectsPath(requestUrl.pathname);
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        let payload;
        try {
            payload = await fetchFigmaJson(options, sessionId, new URL(`/v1/teams/${encodeURIComponent(teamId)}/projects`, FIGMA_API_ORIGIN), `Team ${teamId} 的项目列表`);
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
        sendJson(response, 200, payload);
    }
    async function handleProjectFilesRequest(request, response, requestUrl, options, secureCookies) {
        const projectId = projectIdFromFilesPath(requestUrl.pathname);
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        let payload;
        try {
            payload = await fetchFigmaJson(options, sessionId, new URL(`/v1/projects/${encodeURIComponent(projectId)}/files`, FIGMA_API_ORIGIN), `Project ${projectId} 的文件列表`);
        }
        catch (error) {
            invalidateSessionForError(error, sessionId, response, secureCookies, options);
            throw error;
        }
        sendJson(response, 200, payload);
    }
    function teamIdsForRequest(options, requestUrl) {
        const fromQuery = requestUrl.searchParams.get('teamIds');
        const raw = fromQuery?.trim()
            ? fromQuery
            : readConfiguredTeamIds(options).join(',');
        return normalizeTeamIds(raw);
    }
    async function handleLibrarySyncRequest(request, response, requestUrl, options, secureCookies) {
        const teamIds = teamIdsForRequest(options, requestUrl);
        if (teamIds.length === 0) {
            throw new ApiError({
                status: 400,
                code: 'TEAM_IDS_REQUIRED',
                message: '请先在首页「团队设置」中填写 Team ID 或 Figma 团队链接。team_id 无法通过 API 自动获取。',
            });
        }
        const { sessionId } = await authenticatedSession(request, response, options, secureCookies);
        const files = [];
        const errors = [];
        for (const teamId of teamIds) {
            let projectsPayload;
            try {
                projectsPayload = await fetchFigmaJson(options, sessionId, new URL(`/v1/teams/${encodeURIComponent(teamId)}/projects`, FIGMA_API_ORIGIN), `Team ${teamId} 的项目列表`);
            }
            catch (error) {
                if (error instanceof ApiError && error.invalidatesSession) {
                    invalidateSessionForError(error, sessionId, response, secureCookies, options);
                    throw error;
                }
                errors.push({
                    scope: `team:${teamId}`,
                    message: error instanceof Error ? error.message : '读取项目列表失败',
                    code: error instanceof ApiError ? error.code : undefined,
                });
                continue;
            }
            const projects = isRecord(projectsPayload) && Array.isArray(projectsPayload.projects)
                ? projectsPayload.projects
                : [];
            for (const project of projects) {
                if (!isRecord(project))
                    continue;
                const projectId = String(project.id ?? '');
                const projectName = String(project.name ?? '未命名项目');
                if (!SAFE_PROJECT_ID.test(projectId))
                    continue;
                let filesPayload;
                try {
                    filesPayload = await fetchFigmaJson(options, sessionId, new URL(`/v1/projects/${encodeURIComponent(projectId)}/files`, FIGMA_API_ORIGIN), `Project ${projectId} 的文件列表`);
                }
                catch (error) {
                    if (error instanceof ApiError && error.invalidatesSession) {
                        invalidateSessionForError(error, sessionId, response, secureCookies, options);
                        throw error;
                    }
                    errors.push({
                        scope: `project:${projectId}`,
                        message: error instanceof Error ? error.message : '读取文件列表失败',
                        code: error instanceof ApiError ? error.code : undefined,
                    });
                    continue;
                }
                const projectFiles = isRecord(filesPayload) && Array.isArray(filesPayload.files)
                    ? filesPayload.files
                    : [];
                for (const file of projectFiles) {
                    if (!isRecord(file))
                        continue;
                    const key = String(file.key ?? '');
                    if (!SAFE_FILE_KEY.test(key))
                        continue;
                    files.push({
                        key,
                        name: String(file.name ?? key),
                        url: `https://www.figma.com/design/${encodeURIComponent(key)}`,
                        thumbnailUrl: typeof file.thumbnail_url === 'string'
                            ? file.thumbnail_url
                            : undefined,
                        lastModified: typeof file.last_modified === 'string'
                            ? file.last_modified
                            : undefined,
                        projectId,
                        projectName,
                        teamId,
                    });
                    if (files.length >= MAX_SYNC_FILES)
                        break;
                }
                if (files.length >= MAX_SYNC_FILES)
                    break;
            }
            if (files.length >= MAX_SYNC_FILES)
                break;
        }
        // Enrich missing thumbnails via /meta in small batches.
        const missing = files.filter((file) => !file.thumbnailUrl).slice(0, 20);
        for (let i = 0; i < missing.length; i += SYNC_METADATA_BATCH) {
            const batch = missing.slice(i, i + SYNC_METADATA_BATCH);
            await Promise.all(batch.map(async (file) => {
                try {
                    const metadata = await fetchFigmaJson(options, sessionId, new URL(`/v1/files/${encodeURIComponent(file.key)}/meta`, FIGMA_API_ORIGIN), `Figma 文件 ${file.key} 的 metadata`);
                    const normalized = normalizeFileMetadata(file.key, metadata);
                    if (normalized.thumbnailUrl)
                        file.thumbnailUrl = normalized.thumbnailUrl;
                    if (normalized.lastModified)
                        file.lastModified = normalized.lastModified;
                    if (normalized.name)
                        file.name = normalized.name;
                }
                catch {
                    // thumbnail enrichment is best-effort
                }
            }));
        }
        sendJson(response, errors.length > 0 ? 207 : 200, {
            teamIds,
            files,
            truncated: files.length >= MAX_SYNC_FILES,
            errors,
        });
    }
    function handleLibraryConfigRequest(response, options) {
        const teamIds = readConfiguredTeamIds(options);
        sendJson(response, 200, {
            teamIds,
            configured: teamIds.length > 0,
            maxFiles: MAX_SYNC_FILES,
        });
    }
    async function handleLibraryConfigUpdate(request, response, options, _secureCookies) {
        const payload = await readJsonBody(request);
        if (!isRecord(payload)) {
            throw new ApiError({
                status: 400,
                code: 'INVALID_CONFIG',
                message: '团队同步配置格式不正确。',
            });
        }
        const incoming = normalizeTeamIds(payload.teamIds);
        const previous = readConfiguredTeamIds(options);
        const teamIds = payload.merge === true
            ? [...new Set([...previous, ...incoming])]
            : incoming;
        persistConfiguredTeamIds(teamIds);
        sendJson(response, 200, {
            teamIds,
            configured: teamIds.length > 0,
            maxFiles: MAX_SYNC_FILES,
            reauthorize: false,
        });
    }
    async function handleOAuthRequest(request, response, requestUrl, options, secureCookies) {
        removeExpiredState(options);
        const { pathname } = requestUrl;
        if (request.method === 'GET' && pathname === `${AUTH_PREFIX}/catalog`) { await handleCatalogRequest(request,response,requestUrl); return; }
        if (request.method === 'POST' && pathname === `${AUTH_PREFIX}/catalog/files`) { await handleCatalogFiles(request,response); return; }
        if (request.method === 'POST' && pathname === `${AUTH_PREFIX}/catalog/sources`) { await handleCatalogSource(request,response); return; }
        if (request.method === 'GET' && pathname === `${AUTH_PREFIX}/handoff`) {
            // The claim cookie stays in the initiating app; it is never in the browser URL.
            const id = parseCookies(request).get(HANDOFF_COOKIE);
            const handoff = id ? handoffs.get(id) : undefined;
            if (!handoff) {
                sendJson(response, 410, { error: 'AUTH_HANDOFF_EXPIRED' });
                return;
            }
            if (!handoff.result) {
                sendJson(response, 200, { pending: true });
                return;
            }
            const result = handoff.sessionId && !sessions.has(handoff.sessionId) ? 'expired' : handoff.result;
            response.setHeader('Set-Cookie', [
                serializeCookie(HANDOFF_COOKIE, '', { maxAge: 0, secure: secureCookies }),
                ...(result === 'connected' && handoff.sessionId ? [sessionCookie(handoff.sessionId, secureCookies)] : []),
            ]);
            handoffs.delete(id);
            sendJson(response, 200, { redirect: returnToWithResult(handoff.returnTo, result) });
            return;
        }
        if (request.method === 'GET'
            && pathname === `${AUTH_PREFIX}/session`) {
            await handleSessionRequest(request, response, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname === `${AUTH_PREFIX}/start`) {
            await handleStartRequest(response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname === `${AUTH_PREFIX}/callback`) {
            await handleCallbackRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'DELETE'
            && pathname === `${AUTH_PREFIX}/session`) {
            const sessionId = parseCookies(request).get(SESSION_COOKIE);
            if (sessionId) {
                sessions.delete(sessionId);
                refreshes.delete(sessionId);
                persistSessions(options);
            }
            response.setHeader('Set-Cookie', clearedSessionCookie(secureCookies));
            setNoStore(response);
            response.statusCode = 204;
            response.end();
            return;
        }
        if (request.method === 'GET'
            && pathname.startsWith(`${AUTH_PREFIX}/files/`)
            && pathname.endsWith('/images')) {
            await handleFileImagesRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname.startsWith(`${AUTH_PREFIX}/files/`)
            && pathname.endsWith('/nodes')) {
            await handleFileNodesRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname.startsWith(`${AUTH_PREFIX}/files/`)
            && pathname.endsWith('/renders')) {
            await handleFileRendersRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname.startsWith(`${AUTH_PREFIX}/files/`)) {
            await handleFileRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname === `${AUTH_PREFIX}/file-metadata`) {
            await handleMetadataRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname === `${AUTH_PREFIX}/library/config`) {
            handleLibraryConfigRequest(response, options);
            return;
        }
        if (request.method === 'POST'
            && pathname === `${AUTH_PREFIX}/library/config`) {
            await handleLibraryConfigUpdate(request, response, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && pathname === `${AUTH_PREFIX}/library/sync`) {
            await handleLibrarySyncRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && /^\/api\/auth\/figma\/teams\/[^/]+\/projects$/.test(pathname)) {
            await handleTeamProjectsRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        if (request.method === 'GET'
            && /^\/api\/auth\/figma\/projects\/[^/]+\/files$/.test(pathname)) {
            await handleProjectFilesRequest(request, response, requestUrl, options, secureCookies);
            return;
        }
        const knownPath = pathname === `${AUTH_PREFIX}/catalog`
            || pathname === `${AUTH_PREFIX}/catalog/files`
            || pathname === `${AUTH_PREFIX}/catalog/sources`
            || pathname === `${AUTH_PREFIX}/session`
            || pathname === `${AUTH_PREFIX}/start`
            || pathname === `${AUTH_PREFIX}/callback`
            || pathname === `${AUTH_PREFIX}/file-metadata`
            || pathname === `${AUTH_PREFIX}/library/config`
            || pathname.startsWith(`${AUTH_PREFIX}/files/`);
        if (knownPath) {
            response.setHeader('Allow', pathname === `${AUTH_PREFIX}/catalog` ? 'GET'
                : pathname === `${AUTH_PREFIX}/catalog/files` || pathname === `${AUTH_PREFIX}/catalog/sources` ? 'POST' : 'GET, DELETE');
            throw new ApiError({
                status: 405,
                code: 'METHOD_NOT_ALLOWED',
                message: '该 Figma OAuth API 不支持此 HTTP 方法。',
            });
        }
        throw new ApiError({
            status: 404,
            code: 'NOT_FOUND',
            message: '未找到对应的 Figma OAuth API。',
        });
    }
    restorePendingFlows();
    restoreSessions(options);
    const secureCookies = options.redirectUri.startsWith('https://');
    const middleware = (request, response, next) => {
        if (!request.url) {
            next();
            return;
        }
        let requestUrl;
        try {
            requestUrl = new URL(request.url, LOCAL_REDIRECT_ORIGIN);
        }
        catch {
            next();
            return;
        }
        if (requestUrl.pathname !== AUTH_PREFIX
            && !requestUrl.pathname.startsWith(`${AUTH_PREFIX}/`)) {
            next();
            return;
        }
        if (options.allowedOrigin) {
            const expected = new URL(options.allowedOrigin);
            if (request.headers.host !== expected.host
                || request.headers.origin && request.headers.origin !== expected.origin) {
                sendJson(response, 403, { error: 'Cross-origin OAuth requests are disabled.' });
                return;
            }
        }
        void handleOAuthRequest(request, response, requestUrl, options, secureCookies).catch((error) => {
            if (!response.writableEnded)
                sendApiError(response, error);
        });
    };
    middleware.resolveCatalogFile = resolveCatalogFile;
    middleware.resolveFileNode = resolveFileNode;
    middleware.resolveFileAsset = resolveFileAsset;
    middleware.getCatalogContext = async (request,response) => { const context=await catalogContext(request,response); return {accountId:context.accountId,user:context.account}; };
    middleware.setCatalogCandidates = callback => { if(callback!==undefined&&typeof callback!=='function')throw Error('Invalid catalog candidates callback'); catalogCandidates=callback; };
    return middleware;
}
export function figmaOAuthPlugin(options) {
    const middleware = createFigmaOAuthMiddleware(options);
    return {
        name: 'design-studio-figma-oauth',
        configureServer(server) {
            if(server.httpServer)oauthServerHandlers.set(server.httpServer,middleware);
            server.middlewares.use(middleware);
        },
        configurePreviewServer(server) {
            if(server.httpServer)oauthServerHandlers.set(server.httpServer,middleware);
            server.middlewares.use(middleware);
        },
    };
}
