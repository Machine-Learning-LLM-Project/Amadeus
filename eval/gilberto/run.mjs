import { writeFileSync } from 'node:fs';
import { assignedCases, demonstration } from './fixtures.mjs';
import { evaluateCase } from './evaluate.mjs';

globalThis.fetch = async () => { throw new Error('Network forbidden in offline evaluation'); };
const results = [];
for (const spec of assignedCases()) results.push(await evaluateCase(spec));
results.push(await evaluateCase(assignedCases().find(spec => spec.name === 'G2'), true));
for (const name of ['busy-week', 'overloaded-week']) results.push(await evaluateCase({ name, input: demonstration(name),
  criterion: name === 'busy-week' ? 'Complete, independently valid workload.' : 'Valid partial plan with positive proposals and outstanding work.' }));
const report = { scope: 'Synthetic contract/workflow evidence; not actual LLM accuracy or a baseline comparison.', results };
const output = process.argv[2];
if (output) writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
if (results.some(row => !row.success)) process.exitCode = 1;
