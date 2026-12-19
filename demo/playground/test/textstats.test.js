import assert from "node:assert/strict";
import { test } from "node:test";
import { averageWordLength, sentenceCount, topWords, wordCount } from "../src/textstats.js";

test("wordCount ignores extra whitespace", () => {
	assert.equal(wordCount("  hello   world \n again "), 3);
	assert.equal(wordCount(""), 0);
});

test("sentenceCount treats ... and ?! as one ending", () => {
	assert.equal(sentenceCount("Wait... What?! Yes."), 3);
});

test("topWords is case-insensitive, ignores punctuation, sorts by count", () => {
	assert.deepEqual(topWords("The cat. the dog! THE end, dog?", 2), [
		["the", 3],
		["dog", 2],
	]);
});

test("averageWordLength handles empty text", () => {
	assert.equal(averageWordLength(""), 0);
	assert.equal(averageWordLength("ab abcd"), 3);
});
