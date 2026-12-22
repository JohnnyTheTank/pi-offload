/** YAML frontmatter of markdown files, read the way pi reads it. */
import { parse } from "yaml";

/**
 * Splits a markdown file into its frontmatter and its body. A file without a closed `---` block has
 * no frontmatter. Throws when the block is not valid YAML.
 */
export function parseFrontmatter<T extends Record<string, unknown>>(content: string): { frontmatter: T; body: string } {
	const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
	if (end === -1) return { frontmatter: {} as T, body: text };
	return { frontmatter: (parse(text.slice(4, end)) ?? {}) as T, body: text.slice(end + 4).trim() };
}
