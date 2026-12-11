import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { answer, newsTool, disconnectMcp, clearThread } from './agent.js';
import { runNewsWorkflow, runReviewWorkflow } from './workflow.js';
import { allowWebRead, evolutionIsOpen, firstLink, formatDigest, isWebhookPath, parseIncoming, selectNew, whatsAppText, looksLikeCode, looksLikeGithubToken, parseRepoTarget, parseReview, redactSecrets, splitWhatsAppText, type Article } from './logic.js';
import { AccountStore } from './accounts.js';
import { listWatched, prReviewTools, runPrReview, unwatchRepo, watchRepo } from './pr-review.js';
import { parsePrLink, ReviewQueue, verifySignature } from './pr-review-core.js';
import { handleGithubSetup, handleSetup } from './setup-web.js';
import { applyFix, emptyFixReply, formatDir, githubTools, readRepo, reviewFile, reviewPull, runApply, stageFixCommand, type GitPull } from './codegenius-github.js';
import { handleGuest } from './guest.js';
import { ActionStore, parseConfirmation } from './action-gate.js';
import { bundlesFor, confirmPending, githubDevTools, githubStillActive, planGithubRoute, rememberGithubTurn, toolsForBundles } from './github-dev-tools.js';
import { createGitHubOps } from './github-ops.js';
import { dataDir as runtimeDataDir } from './paths.js';

process.umask(0o077);
const required = ['GROQ_API_KEY', 'ACCOUNT_ENCRYPTION_KEY', 'SETUP_BASE_URL', 'P1_API_TOKEN', 'EVOLUTION_API_KEY', 'EVOLUTION_INSTANCE', 'WHATSAPP_OWNER_NUMBER', 'WEBHOOK_SECRET'];
for (const key of required) if (!process.env[key]) throw new Error(`Set ${key} in .env`);
const owner = process.env.WHATSAPP_OWNER_NUMBER!.replace(/\D/g, '');
const dataDir = runtimeDataDir();
await mkdir(dataDir, { recursive: true });
const statePath = `${dataDir}/bot-state.json`;
type State = { thread: string; lastActive: number; delivered: { url: string; title: string }[]; handled: string[]; lastSchedule: string };
let state: State;
try { state = JSON.parse(await readFile(statePath, 'utf8')); }
catch (error: any) { if (error.code !== 'ENOENT') throw error; state = { thread: randomUUID(), lastActive: 0, delivered: [], handled: [], lastSchedule: '' }; }
const accounts = new AccountStore(`${dataDir}/accounts.db`, process.env.ACCOUNT_ENCRYPTION_KEY!);
await accounts.init();
const actions = new ActionStore(`${dataDir}/accounts.db`, process.env.ACCOUNT_ENCRYPTION_KEY!);
await actions.init();
async function linkedOps(who: string) {
  const linked = await accounts.getGithub(who);
  return linked ? createGitHubOps(linked.token) : null;
}
await accounts.ensureOwner(owner, process.env.GROQ_API_KEY!, process.env.GROQ_BACKUP_API_KEY ?? '', state.thread, state.lastActive);
async function save(): Promise<void> {
  const temp = `${statePath}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state));
  await rename(temp, statePath);
}
const help = `*P1 Assistant*\nSend any message to chat, or send a public HTTPS link to read and discuss that page. Chats reset after one idle hour.\n\n/register — set or replace your Groq keys in a private page\n/account — see whether your primary and backup keys are set\n/deleteaccount — remove your account and current chat\n/newchat — start a fresh chat\n/latest — recent tech news\n/ask <question> — ask about indexed news or a link\n/review <code> — CodeGenius code review (or just paste a \`\`\` code block)\n/github — link GitHub privately (/github status, /github remove)\n/repo owner/name [path] [ref] — review a file, list a folder, or review a PR (owner/name#12 or PR link)\n/fix owner/name path [instruction] — prepare a fix, then /apply <id> to open a PR or /cancel\n/watch owner/repo — auto-review new and updated PRs (/unwatch owner/repo, /watching)\n/prreview <PR link> — post a full review on a PR now\nYou can also just ask, e.g. "review this PR <link>" or "watch my repo owner/repo".\nAsk in chat to merge a PR, open an issue, check CI, manage branches, or make a release. Merge, close, delete, approve, release, and commits to the default branch wait until you reply yes or no.\n/confirm-action <id> — confirm one staged GitHub action\n/sources — approved websites\n/help — show this guide\n\nThe owner can also use /addsource, /removesource and /refresh. Owner digest: 07:00 IST.`;
const evolution = process.env.EVOLUTION_API_URL ?? 'http://127.0.0.1:8080';
async function evolutionReady(): Promise<boolean> {
  try {
    const response = await fetch(`${evolution}/instance/connectionState/${encodeURIComponent(process.env.EVOLUTION_INSTANCE!)}`, {
      headers: { apikey: process.env.EVOLUTION_API_KEY! }, signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Evolution connectionState returned HTTP ${response.status}`);
    return evolutionIsOpen(await response.json());
  } catch (error) {
    console.error(JSON.stringify({ stage: 'evolution.check_failed', error: String(error) }));
    return false;
  }
}
async function send(number: string, text: string): Promise<void> {
  const parts = splitWhatsAppText(redactSecrets(whatsAppText(text)));
  for (const part of parts) {
    if (!part.trim()) continue;
    const response = await fetch(`${evolution}/message/sendText/${encodeURIComponent(process.env.EVOLUTION_INSTANCE!)}`, {
      method: 'POST', headers: { 'content-type': 'application/json', apikey: process.env.EVOLUTION_API_KEY! },
      body: JSON.stringify({ number, text: part }), signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`Evolution sendText returned HTTP ${response.status}`);
  }
  console.log(JSON.stringify({ stage: 'whatsapp.sent', chars: text.length, parts: parts.length }));
}
async function digest(trigger: 'schedule' | 'command'): Promise<void> {
  console.log(JSON.stringify({ stage: 'digest.start', trigger }));
  const account = await accounts.get(owner);
  if (!account) throw new Error('Owner account missing');
  const refresh = await newsTool<{ added: number; errors: Record<string, string> }>('refresh_news');
  const latest = await newsTool<Article[]>('latest_news', { limit: 100 });
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const fresh = selectNew(latest, state.delivered, day);
  if (fresh.length) {
    const stories = [];
    for (const article of fresh) {
      const summary = await runNewsWorkflow({ mode: 'digest', query: 'Summarize this one article in two factual sentences (35-45 words). No heading or URL.', resource: owner, thread: `digest-${day}-${randomUUID()}`, articles: [article] }, account);
      stories.push({ title: article.title, summary, url: article.url, source: article.source });
    }
    await send(owner, formatDigest(day, stories));
    state.delivered.push(...fresh.map(({ url, title }) => ({ url, title })));
    await save();
  } else if (trigger === 'command') await send(owner, 'No new stories since the last digest.');
  if (Object.keys(refresh.errors).length) await send(owner, `Source errors: ${Object.values(refresh.errors).join('; ').slice(0, 1500)}`);
  console.log(JSON.stringify({ stage: 'digest.done', new: fresh.length, sourceErrors: Object.keys(refresh.errors).length }));
}
let digestRunning = false;
async function runDigest(trigger: 'schedule' | 'command'): Promise<void> {
  if (digestRunning) { if (trigger === 'command') await send(owner, 'A refresh is already running.'); return; }
  digestRunning = true;
  try { await digest(trigger); } finally { digestRunning = false; }
}
async function handle(number: string, text: string): Promise<void> {
  if (/gsk_[A-Za-z0-9_-]{10,}/.test(text)) return send(number, 'For your security, do not send API keys in chat. Send /register and use the private setup page. Rotate any key you already sent here.');
  if (looksLikeGithubToken(text)) return send(number, 'For your security, do not send GitHub tokens in chat. Send /github and use the private setup page. Revoke the token you just sent on GitHub.');
  const [command, ...rest] = text.startsWith('/') ? text.split(/\s+/) : ['chat', text];
  const argument = rest.join(' ').trim();
  if (command === '/register') {
    const token = await accounts.issueSetup(number);
    return send(number, `*Set up your Groq keys*\nOpen this private link within 10 minutes:\n${process.env.SETUP_BASE_URL}/setup/${token}\n\nEnter a required Primary key and an optional, different Backup key. After both are checked, confirm the code I send here. Do not send keys in chat.`);
  }
  if (command === '/confirm' && await accounts.hasGithubPending(number)) {
    const login = await accounts.confirmGithub(number, argument);
    return send(number, login ? `GitHub linked as ${login}. Try /repo owner/name or /fix owner/name path.` : 'That confirmation code is invalid or expired. Send /github to start again.');
  }
  if (command === '/confirm') {
    const confirmed = await accounts.confirm(number, argument);
    return send(number, confirmed ? `Account ready. Your keys are saved separately and encrypted.\n\n${help}` : 'That confirmation code is invalid or expired. Use /register to start again if needed.');
  }
  const account = await accounts.get(number);
  if (command === '/help' || command === '/start') return send(number, help);
  if (command === '/account') return send(number, account ? `*Your account*\nPrimary Groq key: set\nBackup Groq key: ${account.backupKey ? 'set' : 'not set'}\nUse /register to replace both.` : 'No account yet. Send /register to add your Groq keys.');
  if (command === '/deleteaccount') {
    if (number === owner) return send(number, 'The owner account is required for the scheduled digest. Use /register to replace its keys.');
    if (account) await clearThread(account.thread);
    await accounts.remove(number);
    return send(number, 'Your account and current chat were removed. Use /register to start again.');
  }
  if (!account) return send(number, 'Welcome to P1 Assistant. Send /register to set your own Groq key, then I can chat and answer questions.');
  if (parseConfirmation(text)) {
    const pending = await confirmPending(number, text, actions, await linkedOps(number));
    if (pending.handled) {
      console.log(JSON.stringify({ stage: 'github.confirmation' }));
      account.lastActive = Date.now();
      await accounts.saveSession(number, account.thread, account.lastActive);
      if (number === owner) { state.thread = account.thread; state.lastActive = account.lastActive; await save(); }
      return send(number, pending.text);
    }
  }
  const now = Date.now();
  if (command === '/newchat' || (account.lastActive && now - account.lastActive >= 3_600_000)) {
    githubTurns.delete(number);
    await clearThread(account.thread);
    account.thread = randomUUID();
    console.log(JSON.stringify({ stage: 'session.new', reason: command === '/newchat' ? 'command' : 'idle' }));
    if (command !== '/newchat') await send(number, `Previous chat expired after one hour.\n\n${help}`);
  } else if (!account.lastActive) await send(number, help);
  account.lastActive = now;
  await accounts.saveSession(number, account.thread, now);
  if (number === owner) { state.thread = account.thread; state.lastActive = now; await save(); }
  if (command === '/newchat') return send(number, help);
  if (command === '/refresh') return number === owner ? runDigest('command') : send(number, 'Only the owner can refresh the shared source pool.');
  if (command === '/sources') {
    const sources = await newsTool<{ id: string; name: string; url: string }[]>('list_sources');
    return send(number, sources.map(item => `${item.name} · ${item.url}\nID: ${item.id}`).join('\n\n') || 'No sources yet.');
  }
  if (command === '/addsource' && argument) {
    if (number !== owner) return send(number, 'Only the owner can change the shared source pool.');
    const source = await newsTool<{ url: string; method: string }>('add_source', { url: argument });
    return send(number, `Added ${source.url} using ${source.method}.`);
  }
  if (command === '/removesource' && argument) {
    if (number !== owner) return send(number, 'Only the owner can change the shared source pool.');
    const source = await newsTool<{ url: string }>('remove_source', { source_id: argument });
    return send(number, `Removed ${source.url} and its indexed articles.`);
  }
  if (command === '/latest') {
    return send(number, await runNewsWorkflow({ mode: 'latest', query: '', resource: number, thread: account.thread }, account));
  }
  if (command === '/github') {
    const linked = await accounts.getGithub(number);
    if (argument === 'status') return send(number, linked ? `GitHub linked as ${linked.login}.` : 'GitHub is not linked. Send /github to link it.');
    if (argument === 'remove') { await accounts.removeGithub(number); await accounts.cancelFix(number); return send(number, 'GitHub token removed from P1. You can also revoke it on GitHub.'); }
    const token = await accounts.issueGithubSetup(number);
    return send(number, `*Link GitHub*\nOpen this private link within 10 minutes:\n${process.env.SETUP_BASE_URL}/github-setup/${token}\n\nUse a fine-grained token limited to chosen repositories with Contents and Pull requests read/write. Then confirm the code I send here. Never send tokens in chat.`);
  }
  if (command === '/watch' || command === '/unwatch') {
    if (!argument) return send(number, `Use ${command} owner/repo.`);
    const token = (await accounts.getGithub(number))?.token ?? '';
    return send(number, command === '/watch' ? await watchRepo(number, argument.split(/\s+/)[0], token, accounts) : await unwatchRepo(number, argument.split(/\s+/)[0], token, accounts));
  }
  if (command === '/watching') return send(number, await listWatched(number, accounts));
  if (command === '/prreview') {
    const target = parsePrLink(argument);
    if (!target) return send(number, 'Use /prreview https://github.com/owner/repo/pull/12 (add "force" to review the same commit again).');
    return send(number, await queuePrReview(number, target.repo, target.number, /\bforce\b/i.test(argument)));
  }
  if (command === '/repo') {
    const target = parseRepoTarget(argument);
    if (!target) return send(number, 'Use /repo owner/name [path] [ref], /repo owner/name#12, or a GitHub PR link.');
    const token = (await accounts.getGithub(number))?.token ?? '';
    try {
      if (target.pr) return send(number, await reviewPull(await newsTool<GitPull>('github_review_pr', { repo: target.repo, number: target.pr, token }), account));
      const result = await readRepo(token, target.repo, target.path, target.ref);
      return send(number, result.type === 'dir' ? formatDir(result) : await reviewFile(result, account));
    } catch (error) { return send(number, `GitHub: ${redactSecrets(error instanceof Error ? error.message : 'request failed').slice(0, 300)}`); }
  }
  if (command === '/fix') {
    const usage = emptyFixReply(argument);
    if (usage) return send(number, usage);
    const linked = await accounts.getGithub(number);
    if (!linked) return send(number, 'Link GitHub first with /github so the fix can become a pull request.');
    try {
      return send(number, await stageFixCommand(number, argument, linked.token, account, accounts));
    } catch (error) { return send(number, `GitHub: ${redactSecrets(error instanceof Error ? error.message : 'request failed').slice(0, 300)}`); }
  }
  if (command === '/apply') {
    const linked = await accounts.getGithub(number);
    const result = await runApply(number, linked?.token ?? null, accounts, (fix, token) => applyFix(fix, token), argument);
    if (result.opened) console.log(JSON.stringify({ stage: 'github.pr_opened' }));
    return send(number, result.text);
  }
  if (command === '/cancel') return send(number, await accounts.cancelFix(number) ? 'Pending fix dropped. Nothing was written.' : 'No pending fix.');
  if (command === '/review' || (command === 'chat' && looksLikeCode(text))) {
    const review = parseReview(text);
    if (!review) return send(number, 'Send your code after /review, ideally inside a ``` code block.');
    console.log(JSON.stringify({ stage: 'review.start', language: review.language || 'auto', chars: review.code.length }));
    return send(number, await runReviewWorkflow({ ...review, resource: number, thread: account.thread }, account));
  }
  if (command === '/ask' || command === 'chat') {
    const question = command === 'chat' ? text : argument;
    if (!question) return send(number, 'Send a question after /ask.');
    const prior = githubStillActive(githubTurns.get(number) ?? []);
    const linkedAccount = await accounts.getGithub(number);
    const plan = planGithubRoute(question, { recentGithub: prior, linked: !!linkedAccount });
    console.log(JSON.stringify({ stage: 'route', github: plan.github, bundles: plan.bundles, linked: plan.linked }));
    if (plan.github && !linkedAccount) {
      githubTurns.set(number, rememberGithubTurn(githubTurns.get(number) ?? [], false));
      return send(number, plan.reply ?? 'Link GitHub with /github.');
    }
    if (plan.github && linkedAccount) {
      githubTurns.set(number, rememberGithubTurn(githubTurns.get(number) ?? [], true));
      const all = {
        ...githubTools(number, linkedAccount.token, account, accounts),
        ...prReviewTools(number, linkedAccount.token, account, accounts, (repo, pr) => queuePrReview(number, repo, pr, false)),
        ...githubDevTools(number, createGitHubOps(linkedAccount.token), actions),
      };
      const tools = toolsForBundles(plan.bundles.length ? plan.bundles : bundlesFor(question), all);
      const readTools = toolsForBundles(['read'], all);
      return send(number, await answer(question, number, account.thread, account.primaryKey, account.backupKey, [], 1200, tools, { readTools }));
    }
    githubTurns.set(number, rememberGithubTurn(githubTurns.get(number) ?? [], false));
    const link = firstLink(question);
    if (link) {
      if (number !== owner && !allowWebRead(webReads, number, Date.now())) return send(number, 'You can read up to five links per hour. Try again later.');
      let page: Article;
      try {
        page = await newsTool<Article>('scrape_page', { url: link });
      } catch (error) {
        console.error(JSON.stringify({ stage: 'web.scrape_failed', error: error instanceof Error ? error.name : 'Error' }));
        return send(number, 'I could not read that link with Firecrawl. Send a public HTTPS page and try again.');
      }
      return send(number, await runNewsWorkflow({ mode: 'web', query: question === link ? 'Summarize this page and its key facts, then cite the URL.' : question, resource: number, thread: account.thread, articles: [page] }, account));
    }
    return send(number, await runNewsWorkflow({ mode: command === '/ask' ? 'ask' : 'chat', query: question, resource: number, thread: account.thread }, account));
  }
  return send(number, 'Unknown command. Use /help.');
}
const githubTurns = new Map<string, boolean[]>();
const reviews = new ReviewQueue();
async function reviewJob(number: string, repo: string, pr: number, options: { force?: boolean; before?: string; automatic?: boolean }): Promise<void> {
  const account = await accounts.get(number);
  const github = await accounts.getGithub(number);
  if (!account || !github) { if (options.automatic) await send(number, `A pull request was updated in ${repo}, but GitHub or Groq is not linked for this account. Send /github and /register.`); return; }
  console.log(JSON.stringify({ stage: 'prreview.start', automatic: !!options.automatic }));
  try {
    const result = await runPrReview({ repo, number: pr, token: github.token, keys: account, force: options.force, before: options.before });
    console.log(JSON.stringify({ stage: 'prreview.done', findings: result.findings.length, inline: result.inline.length, skipped: !!result.skipped }));
    if (result.skipped) { if (!options.automatic) await send(number, `${result.skipped} Send /prreview ${result.url} force to review it again.`); return; }
    await send(number, result.whatsapp);
  } catch (error) {
    console.error(JSON.stringify({ stage: 'prreview.failed', error: error instanceof Error ? error.name : 'Error' }));
    await send(number, `CodeGenius could not review ${repo}#${pr}: ${redactSecrets(error instanceof Error ? error.message : 'request failed').slice(0, 300)}`);
  }
}
async function queuePrReview(number: string, repo: string, pr: number, force: boolean): Promise<string> {
  reviews.enqueue(`${repo.toLowerCase()}#${pr}@manual-${randomUUID()}`, () => reviewJob(number, repo, pr, { force }));
  return `Reviewing ${repo}#${pr}. I will post inline comments on GitHub and send the review here when it is done.`;
}
const prActions = new Set(['opened', 'synchronize', 'reopened']);
async function githubWebhook(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > 5_000_000) { response.writeHead(413).end(); return; } chunks.push(chunk as Buffer); }
  const raw = Buffer.concat(chunks);
  let payload: any;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { response.writeHead(400).end(); return; }
  const repo = typeof payload?.repository?.full_name === 'string' ? payload.repository.full_name : '';
  const watch = repo ? await accounts.getWatch(repo) : null;
  const signature = request.headers['x-hub-signature-256'];
  if (!watch || !verifySignature(watch.secret, raw, typeof signature === 'string' ? signature : undefined)) {
    console.warn(JSON.stringify({ stage: 'github_webhook.rejected' }));
    response.writeHead(401).end(); return;
  }
  const event = request.headers['x-github-event'];
  if (event === 'ping') { response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); return; }
  if (event === 'pull_request' && prActions.has(payload.action) && Number.isInteger(payload.number)) {
    const sha = String(payload.pull_request?.head?.sha ?? '');
    const queued = reviews.enqueue(`${repo.toLowerCase()}#${payload.number}@${sha}`, () => reviewJob(watch.number, repo, payload.number, { automatic: true, before: payload.action === 'synchronize' ? String(payload.before ?? '') : undefined }));
    console.log(JSON.stringify({ stage: 'github_webhook.pull_request', action: payload.action, queued }));
  }
  response.writeHead(202).end('accepted');
}
const processing = new Set<string>();
const webReads = new Map<string, { started: number; count: number }>();
const server = createServer(async (request, response) => {
  if (request.url === '/health') { response.writeHead(200).end('ok'); return; }
  if (request.url === '/github/webhook' && request.method === 'POST') {
    try { await githubWebhook(request, response); } catch (error) { console.error(JSON.stringify({ stage: 'github_webhook.failed', error: error instanceof Error ? error.name : 'Error' })); if (!response.headersSent) response.writeHead(500).end(); }
    return;
  }
  if (await handleSetup(request, response, accounts, send)) return;
  if (await handleGithubSetup(request, response, accounts, send)) return;
  if (await handleGuest(request, response, runNewsWorkflow)) return;
  const received = request.url ?? '';
  if (request.method !== 'POST' || !isWebhookPath(received, process.env.WEBHOOK_SECRET!)) {
    response.writeHead(404).end(); return;
  }
  try {
    let raw = '';
    for await (const part of request) { raw += part; if (raw.length > 1_000_000) throw new Error('Payload too large'); }
    const incoming = parseIncoming(JSON.parse(raw), undefined, process.env.EVOLUTION_INSTANCE);
    if (incoming && !state.handled.includes(incoming.id) && !(await accounts.wasHandled(incoming.id)) && !processing.has(incoming.id)) {
      processing.add(incoming.id);
      try { await handle(incoming.number, incoming.text); await accounts.markHandled(incoming.id); if (incoming.number === owner) { state.handled.push(incoming.id); state.handled = state.handled.slice(-1000); await save(); } }
      catch (error) { console.error(JSON.stringify({ stage: 'message.failed', error: error instanceof Error ? error.name : 'Error' })); try { await send(incoming.number, 'I tried to answer and the model call failed. Ask more narrowly, for example: list my open PRs on p1.'); } catch (sendError) { console.error(JSON.stringify({ stage: 'error_reply.failed', error: sendError instanceof Error ? sendError.name : 'Error' })); } }
      finally { processing.delete(incoming.id); }
    }
    response.writeHead(200).end('ok');
  } catch (error) { console.error(JSON.stringify({ stage: 'webhook.failed', error: String(error) })); response.writeHead(400).end(); }
});
server.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1', () => console.log(JSON.stringify({ stage: 'server.ready', port: process.env.PORT ?? 3000 })));
async function schedule(): Promise<void> {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (parts >= '07:00' && state.lastSchedule !== day && !digestRunning) {
    if (!(await evolutionReady())) return;
    try { await runDigest('schedule'); state.lastSchedule = day; await save(); }
    catch (error) { console.error(JSON.stringify({ stage: 'schedule.failed', error: String(error) })); }
  }
}
setInterval(() => void schedule(), 60_000);
void schedule();
process.on('SIGTERM', () => { server.close(); void disconnectMcp(); void accounts.close(); void actions.close(); });
