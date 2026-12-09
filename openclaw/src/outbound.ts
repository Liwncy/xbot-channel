import { randomUUID } from 'node:crypto';
import type { ChannelMessageSendResult } from 'openclaw/plugin-sdk/channel-message';
import { createMessageReceiptFromOutboundResults } from 'openclaw/plugin-sdk/channel-outbound';
import {
  normalizeAccountId,
  resolveMediaRoots,
  resolvePhoneHost,
  resolveXchatbotApiBaseUrl,
  resolveXchatbotToken,
  type XbotChannelConfigRoot,
  type XbotReplyTarget,
  type XbotRoute,
  type XchatbotReply,
} from './config.ts';
import { createMediaDedupe, MEDIA_DEDUPE_WINDOW_MS } from './media-dedupe.ts';
import { defaultMediaRoots, isLocalImagePath, localizeReplies } from './media.ts';

export type { XchatbotReply };

const mediaDedupe = createMediaDedupe();

export function resolveOutboundReceiver(route: XbotRoute): string {
  return route.kind === 'group' ? route.groupId || route.to : route.userId || route.to;
}

export function buildExplicitTarget(route: XbotRoute): string {
  const prefix = route.platform ? `${route.platform}:` : '';
  if (route.kind === 'group') {
    return `${prefix}group:${route.groupId || route.to}`;
  }
  return `${prefix}user:${route.userId || route.to}`;
}

export function parseExplicitTarget(raw: string, fallbackPlatform = ''): { route: XbotRoute } | null {
  const input = raw.trim();
  if (!input) return null;
  let platform = fallbackPlatform;
  let rest = input;
  const platformMatch = rest.match(/^([a-z0-9_-]+):(group:|user:)/i);
  if (platformMatch) {
    platform = platformMatch[1];
    rest = rest.slice(platform.length + 1);
  }
  if (rest.startsWith('group:')) {
    const groupId = rest.slice('group:'.length).trim();
    if (!groupId) return null;
    return { route: { kind: 'group', platform, to: groupId, groupId } };
  }
  if (rest.startsWith('user:')) {
    const userId = rest.slice('user:'.length).trim();
    if (!userId) return null;
    return { route: { kind: 'direct', platform, to: userId, userId } };
  }
  if (rest.endsWith('@chatroom')) {
    return { route: { kind: 'group', platform, to: rest, groupId: rest } };
  }
  return { route: { kind: 'direct', platform, to: rest, userId: rest } };
}

export type XbotSendResult = ChannelMessageSendResult & {
  ok: boolean;
  sentCount: number;
};

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function extensionFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
  } catch {
    return '';
  }
}

function kindFromHint(params: {
  url: string;
  mimeType?: string;
  fileName?: string;
  hintedType?: string;
  audioAsVoice?: boolean;
}): 'image' | 'video' | 'voice' | 'file' {
  const hinted = asString(params.hintedType).toLowerCase();
  if (hinted === 'voice' || hinted === 'audio') return 'voice';
  if (hinted === 'video' || hinted === 'image' || hinted === 'file') return hinted;

  const mime = asString(params.mimeType).toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'voice';

  const name = asString(params.fileName) || params.url;
  const ext = extensionFromUrl(name) || extensionFromUrl(params.url);
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'avif'].includes(ext)) return 'image';
  if (['mp4', 'mov', 'm4v', 'webm', 'mkv'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'amr', 'silk', 'slk'].includes(ext)) return 'voice';
  if (ext) return 'file';
  if (params.audioAsVoice) return 'voice';
  return 'image';
}

function mapMediaUrl(params: {
  url: string;
  mimeType?: string;
  fileName?: string;
  hintedType?: string;
  audioAsVoice?: boolean;
}): XchatbotReply | null {
  const url = asString(params.url);
  // 本地图片先原样放行，发送前由 localizeReplies 传成链接；别的本地文件仍然不要
  if (!isHttpUrl(url)) {
    return isLocalImagePath(url) && kindFromHint({ ...params, url }) === 'image' ? { type: 'image', url } : null;
  }
  const kind = kindFromHint({ ...params, url });
  if (kind === 'voice') {
    const ext = extensionFromUrl(url);
    return { type: 'voice', url, format: ext === 'silk' || ext === 'slk' ? '4' : '2' };
  }
  if (kind === 'video') return { type: 'video', url };
  if (kind === 'file') {
    return { type: 'link', title: asString(params.fileName) || '文件', url };
  }
  return { type: 'image', url };
}

export function mapOpenClawPayloadToReplies(payload: {
  text?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  audioAsVoice?: boolean;
  asVoice?: boolean;
  mimeType?: string;
  fileName?: string;
  type?: string;
  kind?: string;
}): XchatbotReply[] {
  const audioAsVoice = payload.audioAsVoice === true || payload.asVoice === true;
  const hintedType = asString(payload.type || payload.kind);
  const urls = [
    asString(payload.mediaUrl),
    ...(Array.isArray(payload.mediaUrls) ? payload.mediaUrls.map(asString) : []),
  ].filter(Boolean);
  const unique = [...new Set(urls)];

  const replies: XchatbotReply[] = [];
  for (const url of unique) {
    const mapped = mapMediaUrl({
      url,
      mimeType: payload.mimeType,
      fileName: payload.fileName,
      hintedType,
      audioAsVoice,
    });
    if (mapped) replies.push(mapped);
  }

  const text = normalizeOutboundText(typeof payload.text === 'string' ? payload.text : '');
  if (text) replies.push({ type: 'text', content: text });
  return replies;
}

function trimBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/u, '');
}

/** 第一次失败后依次等 3 秒、10 秒、30 秒再试，共 4 次。 */
export const OUTBOUND_RETRY_DELAYS_MS = [3_000, 10_000, 30_000];
/** 发一条图最长约 90 秒（链接 45 秒 + 回退传文件），单次请求留 100 秒。 */
const OUTBOUND_ATTEMPT_TIMEOUT_MS = 100_000;

type OutboundRaw = { ok?: boolean; sentCount?: number; error?: string; duplicate?: boolean };

/** 网络错误、超时、限流、5xx 和「同一条正在发送」可以重试；4xx 是请求本身有问题，重试没用。 */
export function isRetryableOutboundStatus(status: number): boolean {
  return status === 409 || status === 429 || status >= 500;
}

export async function postOutboundWithRetry(args: {
  url: string;
  token: string;
  body: string;
  onWarn?: (message: string) => void;
  delaysMs?: number[];
  attemptTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<OutboundRaw> {
  const delays = args.delaysMs ?? OUTBOUND_RETRY_DELAYS_MS;
  const doFetch = args.fetchImpl ?? fetch;
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError = 'unknown';

  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    let retryable = true;
    try {
      const response = await doFetch(args.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${args.token}`,
          'content-type': 'application/json',
        },
        body: args.body,
        signal: AbortSignal.timeout(args.attemptTimeoutMs ?? OUTBOUND_ATTEMPT_TIMEOUT_MS),
      });
      const raw = await response.json().catch(() => null) as OutboundRaw | null;
      if (response.ok && raw?.ok === true) return raw;
      lastError = raw?.error || `HTTP ${response.status}`;
      retryable = isRetryableOutboundStatus(response.status);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    args.onWarn?.(
      `[xbot] xchatbot outbound failed (${attempt + 1}/${delays.length + 1}): ${lastError}`,
    );
    if (!retryable) break;
  }
  throw new Error(lastError);
}

function sanitizeOutboundReplies(replies: XchatbotReply[]): XchatbotReply[] {
  const out: XchatbotReply[] = [];
  for (const reply of replies) {
    if (reply.type !== 'text') {
      out.push(reply);
      continue;
    }
    if (looksLikeToolDraft(reply.content)) continue;
    const content = normalizeOutboundText(reply.content);
    if (!content || looksLikeToolDraft(content)) continue;
    out.push({ type: 'text', content });
  }
  return out;
}

export async function sendReplies(args: {
  cfg: XbotChannelConfigRoot;
  route: XbotRoute;
  replies: XchatbotReply[];
  replyToMessageId?: string;
  onWarn?: (message: string) => void;
}): Promise<XbotSendResult> {
  const apiBase = trimBaseUrl(resolveXchatbotApiBaseUrl(args.cfg));
  const token = resolveXchatbotToken(args.cfg);
  if (!apiBase) throw new Error('xchatbotApiBaseUrl is not configured');
  if (!token) throw new Error('xchatbotToken is not configured');
  // 本地图片（image: 行或本地路径）先传成链接，再去重、再发
  const configuredRoots = resolveMediaRoots(args.cfg);
  const sanitized = await localizeReplies(sanitizeOutboundReplies(args.replies), {
    roots: configuredRoots.length ? configuredRoots : defaultMediaRoots(),
    phoneHost: resolvePhoneHost(args.cfg),
    onWarn: args.onWarn,
  });
  if (sanitized.length === 0) {
    return emptySendResult();
  }
  if (!args.route.platform) throw new Error('platform is required');
  const sessionKey = `${args.route.platform}:${args.route.kind}:${args.route.groupId || args.route.userId || args.route.to}`;
  const deduped = mediaDedupe.claim(sessionKey, sanitized);
  const replies = deduped.replies;
  if (deduped.dropped > 0) {
    args.onWarn?.(`[xbot] skipped ${deduped.dropped} duplicate media within ${MEDIA_DEDUPE_WINDOW_MS / 1000}s`);
  }
  if (replies.length === 0) {
    return emptySendResult();
  }

  // 同一次发送的所有重试共用一个 outboundId，xchatbot 据此只真正发一次。
  const body = JSON.stringify({
    platform: args.route.platform,
    source: args.route.kind === 'group' ? 'group' : 'private',
    from: args.route.userId || args.route.to,
    roomId: args.route.groupId,
    messageId: args.replyToMessageId,
    outboundId: randomUUID(),
    replies,
  });
  let raw: OutboundRaw;
  try {
    raw = await postOutboundWithRetry({
      url: `${apiBase}/openclaw/outbound`,
      token,
      body,
      onWarn: args.onWarn,
    });
  } catch (error) {
    deduped.release();
    throw error;
  }

  const messageId = randomUUID();
  return {
    messageId,
    receipt: createMessageReceiptFromOutboundResults({
      results: [{ messageId, channel: 'xbot' }],
      sentAt: Date.now(),
    }),
    ok: true,
    sentCount: typeof raw.sentCount === 'number' ? raw.sentCount : args.replies.length,
  };
}

function emptySendResult(): XbotSendResult {
  const messageId = randomUUID();
  return {
    messageId,
    receipt: createMessageReceiptFromOutboundResults({
      results: [{ messageId, channel: 'xbot' }],
      sentAt: Date.now(),
    }),
    ok: true,
    sentCount: 0,
  };
}

function deliveryId(raw: string): string {
  const room = raw.match(/(\d+@chatroom)/);
  if (room) return room[1];
  const marked = raw.match(/(?:^|:)(?:group|user):(.+)$/);
  if (marked) return marked[1].trim();
  return raw.trim();
}

/** 后续回合往往只带着房间号。先对上进站时记下的路线；纯微信群号没记下就按 golem。 */
export function resolveOutboundRoute(
  to: string,
  targets: Iterable<[string, XbotReplyTarget]> = [],
  accountId = '',
): XbotRoute | undefined {
  const key = to.trim();
  if (!key) return undefined;
  const wantAccount = accountId.trim() ? normalizeAccountId(accountId) : '';
  const sameAccount = (target: XbotReplyTarget) =>
    !wantAccount || normalizeAccountId(target.accountId) === wantAccount;
  for (const [sessionKey, target] of targets) {
    if (!sameAccount(target)) continue;
    if (sessionKey === key || target.to === key) return target.route;
  }
  const bare = deliveryId(key);
  for (const [, target] of targets) {
    if (!sameAccount(target)) continue;
    const route = target.route;
    if (route.groupId === bare || route.userId === bare || route.to === bare || target.to === bare) {
      return route;
    }
  }
  const parsed = parseExplicitTarget(key);
  if (parsed?.route.platform) return parsed.route;
  const room = key.match(/(\d+@chatroom)/)?.[1];
  if (room) return { kind: 'group', platform: 'golem', to: room, groupId: room };
  return undefined;
}

function resolveRoute(to: string, route?: XbotRoute): XbotRoute {
  if (route?.platform) return route;
  const resolved = resolveOutboundRoute(to);
  if (resolved?.platform) return resolved;
  if (route) return route;
  const parsed = parseExplicitTarget(to);
  if (!parsed?.route) throw new Error(`invalid target: ${to}`);
  return parsed.route;
}

export async function sendXbotText(args: {
  cfg: XbotChannelConfigRoot;
  accountId?: string | null;
  to: string;
  text: string;
  route?: XbotRoute;
}): Promise<XbotSendResult> {
  void normalizeAccountId(args.accountId);
  const text = normalizeOutboundText(args.text);
  if (!text) {
    if (looksLikeRejectedDraft(args.text)) return emptySendResult();
    throw new Error('text is required');
  }
  return sendReplies({
    cfg: args.cfg,
    route: resolveRoute(args.to, args.route),
    replies: [{ type: 'text', content: text }],
  });
}

export async function sendXbotMedia(args: {
  cfg: XbotChannelConfigRoot;
  accountId?: string | null;
  to: string;
  text?: string;
  mediaUrl?: string;
  mimeType?: string;
  fileName?: string;
  type?: string;
  audioAsVoice?: boolean;
  asVoice?: boolean;
  route?: XbotRoute;
}): Promise<XbotSendResult> {
  void normalizeAccountId(args.accountId);
  const replies = mapOpenClawPayloadToReplies({
    text: args.text,
    mediaUrl: args.mediaUrl,
    mimeType: args.mimeType,
    fileName: args.fileName,
    type: args.type,
    audioAsVoice: args.audioAsVoice,
    asVoice: args.asVoice,
  });
  if (replies.length === 0) {
    throw new Error('mediaUrl must be a public http(s) URL');
  }
  return sendReplies({
    cfg: args.cfg,
    route: resolveRoute(args.to, args.route),
    replies,
  });
}

const TOOL_XML_TAGS = [
  'invoke',
  'parameter',
  'function_calls',
  'function_call',
  'tool_calls',
  'tool_call',
  'tool_use',
  'thinking',
  'antthinking',
] as const;

const ADVISOR_MARK = /\[Advisor\b/i;
const SYSTEM_HINT_MARK = /\[系统提示：/;
const AUDIO_FILENAME = /^[A-Za-z0-9._\-]+\.(wav|mp3|m4a|ogg|silk|slk)$/i;
const ENGLISH_ADVISOR_LEADS = [
  'The user is asking',
  'The assistant should:',
  'Keep the tone',
  'The executor is stuck',
] as const;

function tidyBlankLines(text: string): string {
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function looksLikeToolDraft(text: string): boolean {
  return TOOL_XML_TAGS.some((tag) => new RegExp(`<${tag}\\b`, 'i').test(text));
}

function looksLikeAdvisorLeak(text: string): boolean {
  if (ADVISOR_MARK.test(text)) return true;
  return ENGLISH_ADVISOR_LEADS.some((lead) => text.toLowerCase().includes(lead.toLowerCase()));
}

function looksLikeSystemEcho(text: string): boolean {
  return SYSTEM_HINT_MARK.test(text) || /^\s*NO_REPLY\s*$/im.test(text);
}

function looksLikeErrorDump(text: string): boolean {
  const raw = String(text || '').trim();
  if (!raw) return false;
  return /^\s*\[ERROR\]/im.test(raw)
    || /^\s*Error code=/im.test(raw)
    || /agent run failed/i.test(raw)
    || /finish_reason:\s*content_filter/i.test(raw);
}

/** 整段都是内部废稿、不该发到微信。 */
export function looksLikeRejectedDraft(text: string): boolean {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  return looksLikeToolDraft(raw)
    || looksLikeAdvisorLeak(raw)
    || looksLikeSystemEcho(raw)
    || looksLikeErrorDump(raw)
    || AUDIO_FILENAME.test(raw.trim());
}

function stripNamedXmlBlocks(text: string, names: readonly string[]): string {
  let s = text;
  for (const name of names) {
    s = s.replace(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}>`, 'gi'), '\n');
    s = s.replace(new RegExp(`<\\/?${name}\\b[^>]*>`, 'gi'), '\n');
    if (new RegExp(`<${name}\\b`, 'i').test(s)) {
      s = s.replace(new RegExp(`<${name}\\b[\\s\\S]*$`, 'gi'), '\n');
    }
  }
  return s;
}

function stripAdvisorLeak(text: string): string {
  let s = text;
  s = s.replace(
    /\[Advisor consultation #\d+\][\s\S]*?\[End of advisor consultation #\d+\]/gi,
    '\n',
  );
  s = s.replace(
    /\[Advisor consultation #\d+\][\s\S]*?(?=(?:^|\n)[\u4e00-\u9fff])/gim,
    '\n',
  );
  s = s.replace(/\[Advisor consultation #\d+\][\s\S]*$/gim, '\n');
  s = s
    .replace(/\[End of advisor consultation #\d+\]/gi, '')
    .replace(/\[Advisor consultation #\d+\]/gi, '')
    .replace(/\[Advisor review\]/gi, '')
    .replace(/\[Advisor[^\]]*\]/gi, '');

  for (const lead of ENGLISH_ADVISOR_LEADS) {
    const escaped = lead.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(
      new RegExp(`(?:^|\\n)\\s*${escaped}[\\s\\S]*?(?=(?:^|\\n)[\\u4e00-\\u9fff]|$)`, 'gim'),
      '\n',
    );
  }
  return s;
}

function stripSystemEcho(text: string): string {
  return text
    .replace(/\[系统提示：[\s\S]*?\[\/系统提示\]/g, '\n')
    .replace(/\[系统提示：[\s\S]*$/g, '\n')
    .replace(/^\s*NO_REPLY\s*$/gim, '');
}

function stripErrorDump(text: string): string {
  return text
    .replace(/^\s*\[ERROR\][^\n]*/gim, '')
    .replace(/^\s*Error code=\S+[^\n]*/gim, '')
    .replace(/^\s*⚠️?\s*Agent run failed[^\n]*/gim, '');
}

/** 工具草稿、顾问旁白、系统回声、报错堆字，一律剥掉。 */
export function stripRejectedDraft(text: string): string {
  if (!text) return text;
  let s = String(text);
  s = stripNamedXmlBlocks(s, TOOL_XML_TAGS);
  s = stripAdvisorLeak(s);
  s = stripSystemEcho(s);
  s = stripErrorDump(s);
  s = tidyBlankLines(s);
  if (AUDIO_FILENAME.test(s)) return '';
  return s;
}

export function normalizeOutboundText(text: string): string {
  if (!text) return '';
  return stripRejectedDraft(String(text).replace(/[\u2028\u2029\u0085]/g, '\n'));
}
