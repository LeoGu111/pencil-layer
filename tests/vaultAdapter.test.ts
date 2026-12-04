import { describe, expect, it, vi } from "vitest";
import { TFile, type FileManager, type Vault } from "obsidian";
import { VaultInkAdapter } from "../src/vaultAdapter";
import { InkStore } from "../src/store";

describe("VaultInkAdapter", () => {
	it("keeps indexed ink on a filesystem that aliases note names differing only in case", async () => {
		const file = Object.assign(new TFile(), { path: "Ink/Note.md.json" });
		const text = JSON.stringify({ version: 1, contentWidth: 0, strokes: [], pageCount: 2 });
		const rename = vi.fn(async (moved: TFile, target: string) => {
			if (moved.path.toLowerCase() === target.toLowerCase()) throw new Error("destination already exists");
			moved.path = target;
		});
		const trashFile = vi.fn(async () => { file.path = ""; });
		const vault = {
			getAbstractFileByPath: (p: string) => p === file.path ? file : null,
			read: async () => text,
			rename,
			adapter: {
				exists: async (p: string) => p === "Ink" || p.toLowerCase() === file.path.toLowerCase(),
				write: vi.fn(),
			},
		} as unknown as Vault;
		const adapter = new VaultInkAdapter(vault, { trashFile } as unknown as FileManager);
		const store = new InkStore(adapter, { root: "Ink" });
		await store.load("Note.md");
		await store.rename("Note.md", "note.md");

		expect(file.path).toBe("Ink/note.md.json");
		expect(rename).toHaveBeenCalledTimes(2);
		expect(trashFile).not.toHaveBeenCalled();
		expect((await new InkStore(adapter, { root: "Ink" }).load("note.md")).pageCount).toBe(2);
	});
	it("uses FileManager.trashFile when removing an indexed sidecar", async () => {
		const file = Object.assign(new TFile(), { path: "Attachments/Ink/Note.md.json" });
		const trashFile = vi.fn().mockResolvedValue(undefined);
		const rawRemove = vi.fn().mockResolvedValue(undefined);
		const vault = {
			getAbstractFileByPath: vi.fn((p: string) => (p === file.path ? file : null)),
			adapter: { exists: vi.fn().mockResolvedValue(false), remove: rawRemove },
		} as unknown as Vault;
		const fileManager = { trashFile } as unknown as FileManager;

		const adapter = new VaultInkAdapter(vault, fileManager);
		await adapter.remove(file.path);

		expect(trashFile).toHaveBeenCalledTimes(1);
		expect(trashFile).toHaveBeenCalledWith(file);
		expect(rawRemove).not.toHaveBeenCalled();
	});

	it("falls back to raw adapter remove when file is not indexed", async () => {
		const trashFile = vi.fn().mockResolvedValue(undefined);
		const rawRemove = vi.fn().mockResolvedValue(undefined);
		const vault = {
			getAbstractFileByPath: vi.fn().mockReturnValue(null),
			adapter: { exists: vi.fn().mockResolvedValue(true), remove: rawRemove },
		} as unknown as Vault;
		const fileManager = { trashFile } as unknown as FileManager;

		const adapter = new VaultInkAdapter(vault, fileManager);
		await adapter.remove("Attachments/Ink/Unindexed.md.json");

		expect(trashFile).not.toHaveBeenCalled();
		expect(rawRemove).toHaveBeenCalledWith("Attachments/Ink/Unindexed.md.json");
	});
});
