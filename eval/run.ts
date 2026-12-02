/**
 * Test runner: loads a fake student, runs the system or baseline, and checks results.
 * 
 * Usage:
 *   node run.ts --student student-01.json --mode system
 *   node run.ts --student student-01.json --mode baseline
 *   node run.ts --all-students --mode system
 * 
 * Output:
 *   Prints a summary with pass/fail status for each rule break type.
 * 
 * Owner: Kadin (test runner)
 */
import path from "node:path";
import dotenv from "dotenv";
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';

import { validateSchedule } from './checker';
import { generateBaselineSchedule } from './baseline';
import { buildSchedule } from '../shared/scheduler/scheduler';
import type { TaskEstimate } from '../shared/llm/task-estimate.ts';
import { UserPreferencesSchema } from '../shared/schemas/preferences';
import { TaskSchema } from '../shared/schemas/task';
import { ClassMeetingSchema } from '../shared/schemas/class-meeting';
import { CommitmentSchema } from '../shared/schemas/commitment';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const BASE_DIR = path.resolve(__dirname, "..");
dotenv.config({path: BASE_DIR.toString() + "/.env"});

interface StudentData {
  studentId: string;
  preferences: z.infer<typeof UserPreferencesSchema>;
  tasks: z.infer<typeof TaskSchema>[];
  classMeetings: z.infer<typeof ClassMeetingSchema>[];
  commitments: z.infer<typeof CommitmentSchema>[];
}

interface TestResult {
  studentId: string;
  mode: 'system' | 'baseline';
  schedule: { blocks: any[] };
  checkResult: { ok: boolean; violations: any[] };
  violationCounts: Record<string, number>;
  passed: boolean;
}

/** Load a student fixture file. */
function loadStudent(path: string): StudentData {
  const content = readFileSync(path, 'utf-8');
  const student = JSON.parse(content);
  
  // Validate against schemas
  const preferences = UserPreferencesSchema.parse(student.preferences);
  const tasks = student.tasks.map((t: unknown) => TaskSchema.parse(t));
  const classMeetings = student.classMeetings.map((c: unknown) => ClassMeetingSchema.parse(c));
  const commitments = student.commitments.map((cm: unknown) => CommitmentSchema.parse(cm));
  
  return {
    studentId: student.studentId,
    preferences,
    tasks,
    classMeetings,
    commitments,
  };
}

/** Get all student fixture paths. */
function getStudentPaths(studentsDir: string): string[] {
  if (!existsSync(studentsDir)) {
    console.error(`Students directory not found: ${studentsDir}`);
    process.exit(1);
  }
  
  const files = readdirSync(studentsDir)
    .sort();
  
  return files
    .filter(f => f.endsWith('.json'))
    .map(f => join(studentsDir, f));
}

/** Run a single test case. */
function runTest(
  studentPath: string,
  mode: 'system' | 'baseline'
): TestResult {
  const student = loadStudent(studentPath);
  
  // In mock mode, we'll use the scheduler without calling LLM
  // In live mode, you'd call the LLM edge function to get estimates
  const useMock = process.env.LLM_MODE === 'mock';

  let schedule;
  
  if (mode === 'system') {
    // System mode: use Fernando's scheduler
    if (useMock) {
      // Create mock estimates - in real use, this would come from LLM
      // For testing, we'll pass mock estimates that the scheduler can use
      const mockEstimates: TaskEstimate[] = student.tasks.map((task, idx) => {
        const estimatedMinutes = task.estimatedMinutes ?? 60;
        const isSplittable = task.splittable ?? true;
        const sessionMinutes = isSplittable && estimatedMinutes > 60
          ? [Math.ceil(estimatedMinutes / 2), Math.floor(estimatedMinutes / 2)]
          : [estimatedMinutes];
        const priorityRank = idx + 1; // 1-based complete ordering
        const rationale = task.description || `Estimated ${estimatedMinutes} minutes for ${task.title}`;
        return {
          taskId: task.id,
          estimatedMinutes,
          sessionMinutes,
          priorityRank,
          rationale: rationale.slice(0, 500),
        };
      });
      
      const result = buildSchedule({
        tasks: student.tasks,
        classes: student.classMeetings,
        commitments: student.commitments,
        preferences: student.preferences,
        now: new Date(),
        estimates: mockEstimates,
      });
      
      schedule = result.schedule;
    } else {
      console.error('Live mode not yet implemented for system mode');
      process.exit(1);
    }
  } else {
    // Baseline mode: use the naive generator
    schedule = generateBaselineSchedule(
      student.preferences,
      student.tasks,
      student.classMeetings,
      student.commitments
    );
  }
  
  // Validate the schedule
  const checkResult = validateSchedule(
    { blocks: schedule.blocks },
    student.preferences,
    student.tasks,
    student.classMeetings,
    student.commitments
  );
  
  // Count violations by kind
  const violationCounts: Record<string, number> = {
    overlap: 0,
    missed_deadline: 0,
    class_conflict: 0,
    commitment_conflict: 0,
    outside_hours: 0,
  };
  
  for (const v of checkResult.violations) {
    violationCounts[v.kind]++;
  }
  
  return {
    studentId: student.studentId,
    mode,
    schedule,
    checkResult,
    violationCounts,
    passed: checkResult.ok,
  };
}

/** Print a formatted summary. */
function printSummary(results: TestResult[]): void {
  console.log('\n' + '='.repeat(60));
  console.log('EVALUATION RESULTS');
  console.log('='.repeat(60));
  
  let totalPassed = 0;
  let totalFailed = 0;
  
  for (const result of results) {
    const status = result.passed ? '✓ PASS' : '✗ FAIL';
    const modeLabel = result.mode === 'system' ? 'SYSTEM' : 'BASELINE';
    console.log(`\n${status} | Student: ${result.studentId} | Mode: ${modeLabel}`);
    
    if (result.violationCounts.overlap > 0) {
      console.log(`  - Overlaps: ${result.violationCounts.overlap}`);
    }
    if (result.violationCounts.missed_deadline > 0) {
      console.log(`  - Missed deadlines: ${result.violationCounts.missed_deadline}`);
    }
    if (result.violationCounts.class_conflict > 0) {
      console.log(`  - Class conflicts: ${result.violationCounts.class_conflict}`);
    }
    if (result.violationCounts.commitment_conflict > 0) {
      console.log(`  - Commitment conflicts: ${result.violationCounts.commitment_conflict}`);
    }
    if (result.violationCounts.outside_hours > 0) {
      console.log(`  - Outside hours: ${result.violationCounts.outside_hours}`);
    }
    
    if (result.checkResult.ok) {
      totalPassed++;
    } else {
      totalFailed++;
      console.log('\n  Violations:');
      for (const v of result.checkResult.violations) {
        console.log(`    [${v.kind}] ${v.message}`);
      }
    }
  }
  
  console.log('\n' + '-'.repeat(60));
  console.log(`Total: ${results.length} | Passed: ${totalPassed} | Failed: ${totalFailed}`);
  console.log(`Success rate: ${((totalPassed / results.length) * 100).toFixed(1)}%`);
  console.log('='.repeat(60) + '\n');
}

/** Write results to a summary file in ./eval/results. */
function writeSummaryFile(results: TestResult[], mode: 'system' | 'baseline', studentPaths: string[]): void {
  const resultsDir = join(__dirname, 'results');
  
  // Create results directory if it doesn't exist
  if (!existsSync(resultsDir)) {
    try {
      // Try to create directory
      // Node.js fs.mkdirSync will throw if parent doesn't exist
      // but we've already checked existsSync, so this should work
    } catch (e) {
      console.warn(`Could not create results directory: ${e}`);
    }
  }
  
  const timestamp = new Date().toISOString();
  const modeLabel = mode === 'system' ? 'SYSTEM' : 'BASELINE';
  
  // Sort results by student ID for consistent output
  const sortedResults = [...results].sort((a, b) => a.studentId.localeCompare(b.studentId));
  
  let fileContent = `# Evaluation Results\n`;
  fileContent += `Generated: ${timestamp}\n`;
  fileContent += `Mode: ${modeLabel}\n`;
  fileContent += `Students tested: ${studentPaths.length}\n\n`;
  
  fileContent += `## Summary\n\n`;
  fileContent += `| Student | Mode | Status | Violations |\n`;
  fileContent += `|---------|------|--------|------------|\n`;
  
  let totalPassed = 0;
  let totalFailed = 0;
  
  for (const result of sortedResults) {
    const status = result.passed ? 'PASS' : 'FAIL';
    const violationCount = Object.values(result.violationCounts).reduce((a, b) => a + b, 0);
    fileContent += `| ${result.studentId} | ${modeLabel} | ${status} | ${violationCount} |\n`;
    
    if (result.passed) {
      totalPassed++;
    } else {
      totalFailed++;
    }
  }
  
  fileContent += `\n### Totals\n`;
  fileContent += `- Total: ${results.length}\n`;
  fileContent += `- Passed: ${totalPassed}\n`;
  fileContent += `- Failed: ${totalFailed}\n`;
  fileContent += `- Success rate: ${((totalPassed / results.length) * 100).toFixed(1)}%\n\n`;
  
  fileContent += `## Details\n\n`;
  
  for (const result of sortedResults) {
    fileContent += `### ${result.studentId}\n\n`;
    fileContent += `- Mode: ${modeLabel}\n`;
    fileContent += `- Status: ${result.passed ? 'PASS' : 'FAIL'}\n\n`;
    
    if (!result.passed) {
      fileContent += `- Violations:\n`;
      for (const v of result.checkResult.violations) {
        fileContent += `  - [${v.kind}] ${v.message}\n`;
      }
      fileContent += `\n`;
    }
  }
  
  // Write to file
  try {
    const filePath = join(resultsDir, `evaluation-${modeLabel}-${timestamp.split('T')[0].replace(/-/g, '')}.md`);
    writeFileSync(filePath, fileContent, 'utf-8');
    console.log(`Results written to: ${filePath}`);
  } catch (e) {
    console.warn(`Could not write results file: ${e}`);
  }
}

/** Main entry point. */
function main(): void {
  const studentsDir = join(__dirname, 'fixtures', 'students');
  
  // Parse command line arguments
  const args = process.argv.slice(2);
  let studentPaths: string[] = [];
  let mode: 'system' | 'baseline' = 'system';
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--student') {
      const path = args[index + 1];
      if (!path || path.startsWith('--')) {
        console.error('--student requires a fixture path');
        process.exit(1);
      }
      studentPaths.push(path);
      index++;
    } else if (arg === '--all-students') {
      studentPaths = getStudentPaths(studentsDir);
    } else if (arg === '--mode') {
      const value = args[index + 1];
      if (value !== 'system' && value !== 'baseline') {
        console.error("--mode must be either 'baseline' or 'system'");
        process.exit(1);
      }
      mode = value;
      index++;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node run.ts [options]

Options:
  --student <path>   Run on a specific student file (can specify multiple)
  --all-students     Run on all students in eval/fixtures/students/
  --mode <mode>      Run in 'baseline' (default) or 'system' mode
  --help, -h         Show this help

Environment:
  LLM_MODE=mock      Use mock mode (default, no cost)
  LLM_MODE=live      Use live LLM (not yet implemented for SYSTEM mode)

Modes:
  baseline           Use naive greedy scheduler (no LLM)
  system             Use Fernando's scheduler with mock LLM estimates
`);
      process.exit(0);
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }
  
  // Run tests
  const results: TestResult[] = [];
  
  if (studentPaths.length > 0) {
    // Run on specific students
    for (const path of studentPaths) {
      const modeLabel = mode === 'baseline' ? 'baseline' : 'system';
      console.log(`\nRunning test for ${path} in ${modeLabel} mode...`);
      const result = runTest(path, mode);
      results.push(result);
    }
  } else {
    // Run on all students
    for (const path of getStudentPaths(studentsDir)) {
      const modeLabel = mode === 'baseline' ? 'baseline' : 'system';
      console.log(`\nRunning test for ${path} in ${modeLabel} mode...`);
      const result = runTest(path, mode);
      results.push(result);
    }
  }
  
  // Print summary
  printSummary(results);
  
  // Write results to file
  writeSummaryFile(results, mode, studentPaths);
  
  // Exit with error code if any tests failed
  process.exit(results.filter(r => !r.passed).length > 0 ? 1 : 0);
}

main();
