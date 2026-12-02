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

import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';

import { validateSchedule } from './checker.js';
import { generateBaselineSchedule } from './baseline.js';
import { UserPreferencesSchema } from './../shared/schemas/preferences.js';
import { TaskSchema } from './../shared/schemas/task.js';
import { ClassMeetingSchema } from './../shared/schemas/class-meeting.js';
import { CommitmentSchema } from './../shared/schemas/commitment.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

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
  
  const jsonFiles = readdirSync(studentsDir)
    .filter(f => /^student-\d+\.json$/.test(f))
    .sort();
  
  return jsonFiles.map(f => join(studentsDir, f));
}

/** Run a single test case. */
function runTest(
  studentPath: string,
  mode: 'system' | 'baseline'
): TestResult {
  const student = loadStudent(studentPath);
  
  // In mock mode, we'll just use the checker directly without calling LLM
  // In live mode, you'd call the LLM edge function here
  const useMock = process.env.LLM_MODE === 'mock';
  
  let schedule;
  
  if (mode === 'system') {
    // System mode: would use scheduler + checker loop
    // For now, we'll use a simple placeholder schedule
    if (useMock) {
      // Create a mock schedule - in real use, this would come from the LLM
      // For testing, we'll just create a schedule that might have violations
      schedule = {
        blocks: [],
      };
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

/** Main entry point. */
function main(): void {
  const studentsDir = join(__dirname, 'fixtures', 'students');
  
  // Parse command line arguments
  const args = process.argv.slice(2);
  let studentPaths: string[] = [];
  let mode: 'system' | 'baseline' = 'baseline';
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
  LLM_MODE=mock      Use mock mode (default)
  LLM_MODE=live      Use live LLM (not yet implemented)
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
  
  // Exit with error code if any tests failed
  process.exit(results.filter(r => !r.passed).length > 0 ? 1 : 0);
}

main();
