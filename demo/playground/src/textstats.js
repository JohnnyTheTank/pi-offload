// Small text statistics library. It has a few bugs on purpose, so the agents have work to do.

/** Number of words in a text. */
export function wordCount(text) {
	return text.split(" ").length;
}

/** Number of sentences (ending in . ! or ?). */
export function sentenceCount(text) {
	return (text.match(/[.!?]/g) || []).length;
}

/** The n most frequent words, lowercase, as [word, count] pairs. */
export function topWords(text, n = 3) {
	const counts = {};
	for (const word of text.split(" ")) {
		counts[word] = (counts[word] || 0) + 1;
	}
	return Object.entries(counts)
		.sort((a, b) => a[1] - b[1])
		.slice(0, n);
}

/** Average word length, rounded to one decimal. */
export function averageWordLength(text) {
	const words = text.split(" ");
	const total = words.reduce((sum, w) => sum + w.length, 0);
	return Math.round((total / words.length) * 10) / 10;
}
