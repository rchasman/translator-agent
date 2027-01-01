import { readJob } from "../../../../../lib/job-access";

export async function GET(request: Request, { params }: { params: Promise<{ id: string; locale: string }> }) {
  const { id, locale } = await params;
  return readJob(request, id, locale);
}
