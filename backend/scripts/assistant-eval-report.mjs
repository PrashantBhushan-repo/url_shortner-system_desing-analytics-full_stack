// Usage: npm --prefix backend run assistant:eval-report -- [days]
// Prints an aggregate answer-quality report (counts only; no conversation text).
import { loadEnvironment } from '../src/config/environment.js';
loadEnvironment();
const { default: prisma } = await import('../src/config/prismaClient.js');
const { evaluationReport, formatReport } = await import('../src/assistant/evaluation/report.js');
const days = Number(process.argv[2] || 7);
if (!Number.isInteger(days) || days < 1 || days > 90) { console.error('Usage: assistant:eval-report [days 1-90]'); process.exit(2); }
try {
  const report = await evaluationReport(prisma, { days });
  console.log(process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
} catch (error) {
  console.error(`Report failed: ${error.code === 'P2010' || /AssistantEvaluation/.test(error.message) ? 'run `npm --prefix backend run db:migrate` first' : error.message}`);
  process.exitCode = 1;
} finally { await prisma.$disconnect(); }
