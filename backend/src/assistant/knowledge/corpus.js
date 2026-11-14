import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const knowledgeDirectory = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = resolve(knowledgeDirectory, '../../../..');
const identifier = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);
const topics = z.enum(['links', 'analytics', 'domains', 'security', 'integrations', 'billing', 'settings']);
const route = z.string().regex(/^\/(?:$|dashboard$|help$|pricing$|billing$|auth$|settings\/(?:profile|password|security|two-factor|appearance|domains|team|api-keys|webhooks|integrations)$)/);
const sourcePath = z.string().regex(/^(?:backend\/(?:src\/(?:routes|controllers|services|utils|tracking|mcp)\/|worker\/|prisma\/)|frontend\/src\/).+\.(?:jsx?|prisma)$/)
  .refine(value => !value.split('/').some(part => part === '..' || part.startsWith('.')), 'Invalid evidence path');
export const articleSchema = z.object({
  schemaVersion: z.literal(1), id: identifier, title: z.string().min(8).max(120),
  summary: z.string().min(20).max(600), topics: z.array(topics).min(1).max(3),
  audience: z.literal('public'), status: z.literal('published'), version: z.number().int().positive(),
  reviewedAt: z.iso.date(), routes: z.array(route).min(1).max(4),
  evidence: z.array(z.object({ path: sourcePath, anchor: z.string().min(3).max(120) }).strict()).min(1).max(6),
  sections: z.array(z.object({ id: identifier, text: z.string().min(30).max(1400) }).strict()).min(2).max(6),
}).strict();
export const sha256 = value => createHash('sha256').update(value).digest('hex');
// Deliberately narrow guardrails, not a claim of complete DLP or factual verification.
const sensitive = [
  /-----BEGIN .*PRIVATE KEY-----/i, /\b(?:gh[pousr]_|github_pat_|glsa_|glc_|GOCSPX-)[A-Za-z0-9_-]{8,}/,
  /\b(?:password|secret|token|api[_-]?key)\s*[=:]\s*["']?[A-Za-z0-9_\/-]{8,}/i,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/, /\barn:aws:/i,
  /\b(?:vol|i)-[0-9a-f]{8,}\b/, /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
];
const unsupported = /\b(?:100% accurate|guaranteed delivery|unlimited free forever|guaranteed uptime|exact physical location)\b/i;
export function validateArticles(input) {
  if (!Array.isArray(input) || !input.length) throw new Error('Knowledge corpus is empty');
  const articles = input.map(value => articleSchema.parse(value));
  const ids = new Set();
  for (const article of articles) {
    if (ids.has(article.id)) throw new Error(`Duplicate article: ${article.id}`);
    ids.add(article.id);
    if (new Set(article.sections.map(section => section.id)).size !== article.sections.length) throw new Error(`Duplicate section: ${article.id}`);
    if (new Set(article.topics).size !== article.topics.length) throw new Error(`Duplicate topic: ${article.id}`);
    const text = [article.title, article.summary, ...article.sections.map(section => section.text)].join('\n');
    if (sensitive.some(pattern => pattern.test(text))) throw new Error(`Potential sensitive content: ${article.id}`);
    if (unsupported.test(text)) throw new Error(`Unsupported guarantee: ${article.id}`);
    if (/<\/?(?:script|iframe)|javascript:|data:text\/html/i.test(text)) throw new Error(`Executable content: ${article.id}`);
  }
  return articles.sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

export async function validateEvidence(articles, reviews, readSource) {
  const required = new Set(articles.flatMap(article => article.evidence.map(item => item.path)));
  if (Object.keys(reviews).some(path => !required.has(path)) || required.size !== Object.keys(reviews).length) throw new Error('Source review inventory does not match evidence');
  const cache = new Map();
  for (const path of [...required].sort()) {
    const review = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), reviewedAt: z.iso.date() }).strict().parse(reviews[path]);
    // Normalize line endings so a Windows checkout and Linux CI agree.
    const source = (await readSource(path)).replace(/\r\n/g, '\n');
    if (sha256(source) !== review.sha256) throw new Error(`Knowledge source changed; review dependent articles: ${path}`);
    cache.set(path, source);
  }
  for (const article of articles) for (const { path, anchor } of article.evidence) {
    if (!cache.get(path).includes(anchor)) throw new Error(`Missing evidence anchor: ${article.id} -> ${path}`);
    if (reviews[path].reviewedAt < article.reviewedAt) throw new Error(`Evidence review predates article: ${article.id}`);
  }
}

export function compileCorpus(input) {
  const articles = validateArticles(input);
  const chunks = articles.flatMap(article => article.sections.map(section => ({
    id: `${article.id}:${section.id}`, articleId: article.id, version: article.version,
    title: article.title, heading: section.id, text: section.text, topics: article.topics,
    audience: article.audience, citation: { articleId: article.id, sectionId: section.id, routes: article.routes },
    contentHash: sha256(JSON.stringify([article.title, article.topics, section, article.version, article.routes])),
  })));
  // No wall-clock build timestamp: identical approved inputs produce the same digest.
  return { schemaVersion: 1, corpusHash: sha256(JSON.stringify(articles)), articles, chunks };
}

export async function loadPackagedCorpus() {
  const directory = resolve(knowledgeDirectory, 'content');
  const files = (await readdir(directory)).sort();
  if (files.some(file => !/^[a-z][a-z0-9-]+\.json$/.test(file))) throw new Error('Unexpected content entry');
  const articles = validateArticles(await Promise.all(files.map(async file => {
    const article = JSON.parse(await readFile(resolve(directory, file), 'utf8'));
    if (`${article.id}.json` !== file) throw new Error('Article ID must match filename');
    return article;
  })));
  return compileCorpus(articles);
}

export async function loadApprovedCorpus() {
  const corpus=await loadPackagedCorpus();
  const reviews = JSON.parse(await readFile(resolve(knowledgeDirectory, 'source-reviews.json'), 'utf8'));
  await validateEvidence(corpus.articles, reviews, path => readFile(resolve(repositoryRoot, path), 'utf8'));
  return corpus;
}
