import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { externalRatings, parseRatingIds } from '@/lib/external-ratings';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const ids = parseRatingIds(new URL(req.url).searchParams.get('ids'));
  if (!ids) return jsonError('请提供不超过 50 个有效的豆瓣作品编号', 400);
  const result = await externalRatings(ids, req.signal);
  return NextResponse.json(result, {headers:{'Cache-Control':'private, no-store'}});
}
