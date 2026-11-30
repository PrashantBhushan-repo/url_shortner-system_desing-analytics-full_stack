import "./config.js";
import { observePrismaQuery, registerPrismaMetrics, withSlowQueryContext } from '../telemetry/database.js';
import { PrismaClient } from "../generated/prisma/client.js";

const base = new PrismaClient({ log: [{ level: 'query', emit: 'event' }] });
base.$on?.('query', observePrismaQuery);
registerPrismaMetrics(base, 'api');
const prisma = withSlowQueryContext(base);

export default prisma;
