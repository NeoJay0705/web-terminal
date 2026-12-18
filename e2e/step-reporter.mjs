// Prints one PASS/FAIL line per test.step (V9 steps a-k).
export default class StepReporter {
  onStepEnd(test, result, step) {
    if (step.category !== 'test.step') return;
    console.log(`  ${step.error ? 'FAIL' : 'PASS'}  ${step.title} (${step.duration} ms)`);
  }
}
