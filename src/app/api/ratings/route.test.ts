import { expect,it,vi } from 'vitest';
import { GET } from './route';
import { guardRequest } from '@/lib/api-guard';
import { externalRatings } from '@/lib/external-ratings';
import { NextResponse } from 'next/server';
vi.mock('@/lib/api-guard', async original => ({...await original<typeof import('@/lib/api-guard')>(), guardRequest:vi.fn()}));
vi.mock('@/lib/external-ratings', async original => ({...await original<typeof import('@/lib/external-ratings')>(),externalRatings:vi.fn()}));

it('guards before validation and never forwards arbitrary parameters to the upstream',async()=>{
  const request=new Request('https://example.org/api/ratings?ids=123&url=http://example.org');
  vi.mocked(guardRequest).mockReturnValueOnce(NextResponse.json({error:'拒绝'},{status:401}));
  expect((await GET(request)).status).toBe(401);
  expect((await GET(new Request('https://example.org/api/ratings?ids=invalid'))).status).toBe(400);
  expect(externalRatings).not.toHaveBeenCalled();
  vi.mocked(externalRatings).mockResolvedValueOnce({items:{},partial:true});
  const res=await GET(request);
  expect(await res.json()).toEqual({items:{},partial:true});
  expect(externalRatings).toHaveBeenCalledWith(['123'],request.signal);
  expect(res.headers.get('cache-control')).toContain('no-store');
});
