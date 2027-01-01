import { readJob } from "../../../../lib/job-access";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return readJob(request, (await params).id);
}
