import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasRunnableDoctests } from '../../scripts/ci/rust-doctests.mjs';

test('text, json, and ignored examples are not runnable doctests', () => {
  assert.equal(hasRunnableDoctests('//! ```text\n//! cargo test\n//! ```\n/// ```json\n/// {}\n/// ```\n/// ```ignore\n/// let x = 1;\n/// ```\n'), false);
});

test('unlabelled and explicitly Rust examples are runnable doctests', () => {
  assert.equal(hasRunnableDoctests('/// ```\n/// let x = 1;\n/// ```\n'), true);
  assert.equal(hasRunnableDoctests('/// ```rust\n/// let x = 1;\n/// ```\n'), true);
  assert.equal(hasRunnableDoctests('/// ```no_run\n/// let x = 1;\n/// ```\n'), true);
  assert.equal(hasRunnableDoctests('/// ```compile_fail\n/// let x = 1;\n/// ```\n'), true);
});

test('unknown fence annotations run conservatively and ignore wins', () => {
  assert.equal(hasRunnableDoctests('/// ```mermaid\n/// graph TD;\n/// ```\n'), true);
  assert.equal(hasRunnableDoctests('/// ```rust,ignore\n/// let x = 1;\n/// ```\n'), false);
});

test('unterminated fences fail instead of silently skipping doctests', () => {
  assert.throws(() => hasRunnableDoctests('/// ```rust\n/// let x = 1;\n'), /unterminated/i);
});

test('tilde fences and indented markdown code blocks are runnable doctests', () => {
  assert.equal(hasRunnableDoctests('/// ~~~rust\n/// let x = 1;\n/// ~~~\n'), true);
  assert.equal(hasRunnableDoctests('/// Example:\n///\n///     let x = 1;\n'), true);
  assert.equal(hasRunnableDoctests('/// 1. item\n///    continuation\n'), false);
});
