import { uploadBook, type UploadKind } from "./api";
import { conflictPatch, isBusyError, isDeletingConflict, type UploadJob } from "./uploads";

// The upload cards and the files still waiting to be sent. They live outside the library page: when they were the
// page's own state, opening a book while three files waited dropped the three (and the cards of those already sent).

/** What the form hands over: one entry per file (a single file keeps the title typed in the form). */
export type UploadRequest = { files: { file: File; title: string }[]; author: string; kind: UploadKind };

let jobs: UploadJob[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const set = (next: UploadJob[]) => { jobs = next; for (const l of [...listeners]) l(); };

export const uploadJobs = (): UploadJob[] => jobs;
export const subscribeUploadJobs = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const updateUploadJob = (key: string, p: Partial<UploadJob>) => set(jobs.map((j) => (j.key === key ? { ...j, ...p } : j)));
export const dismissUploadJob = (key: string) => set(jobs.filter((j) => j.key !== key));

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Send the files one POST at a time (each is quick); a full server queue or the rate limit means wait and retry.
 * A sent file's card turns to "processing" with its book id: the library page follows it from there. */
export async function sendUploads(req: UploadRequest): Promise<void> {
  const fresh = req.files.map(({ file, title }) => ({ file, title, key: `job-${++seq}` }));
  set([...jobs, ...fresh.map(({ key, title }): UploadJob => ({ key, title, phase: "waiting", message: "Waiting to upload" }))]);
  for (const { file, title, key } of fresh) {
    for (let attempt = 0; ; attempt++) {
      updateUploadJob(key, { phase: "uploading" });
      try {
        const { book_id } = await uploadBook(file, title, req.author, req.kind);
        updateUploadJob(key, { phase: "processing", bookId: book_id, status: { status: "processing", message: "Queued" } });
        break;
      } catch (err) {
        if (isBusyError(err) && attempt < 40) {
          updateUploadJob(key, { phase: "waiting", message: "Waiting for a free upload slot" });
          await wait(15000);
          continue;
        }
        if (isDeletingConflict(err) && attempt < 60) {  // the same file is still being deleted: send it once that ends
          updateUploadJob(key, { phase: "waiting", message: "Waiting for the earlier copy to finish deleting" });
          await wait(5000);
          continue;
        }
        const dup = conflictPatch(err);
        updateUploadJob(key, dup ?? { phase: "error", message: (err as Error).message });
        break;
      }
    }
  }
}
