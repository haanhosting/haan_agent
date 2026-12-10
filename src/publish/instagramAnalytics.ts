/**
 * Read-only Instagram analytics for the dashboard's Analytics tab.
 * Account + recent media always; reach / views / saves etc. only when the token
 * carries the insights permission (instagram_manage_insights, or
 * instagram_business_manage_insights for Instagram-Login tokens).
 * NOTE: functions/api/[[route]].js carries a plain-JS port of this file for the
 * Cloudflare deployment — keep the two in sync.
 */

const ACCOUNT_METRICS = [
  'reach',
  'views',
  'accounts_engaged',
  'total_interactions',
  'likes',
  'comments',
  'shares',
  'saves',
  'profile_links_taps'
];
const MEDIA_METRICS = 'reach,views,likes,comments,shares,saved,total_interactions';
/** Newest posts that get a per-post insights call (keeps the request count bounded). */
const MEDIA_INSIGHTS_LIMIT = 20;

export async function fetchInstagramAnalytics(options: {
  token?: string;
  userId?: string;
  days?: number;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<any> {
  const { token, userId } = options;
  const doFetch = options.fetchImpl || fetch;
  if (!token || !userId) {
    return { ok: false, error: 'IG_ACCESS_TOKEN and IG_USER_ID are not set where this dashboard runs.' };
  }
  const days = Math.min(30, Math.max(7, Math.round(Number(options.days) || 28)));
  const until = Math.floor((options.now ?? Date.now()) / 1000);
  const since = until - days * 86400;
  const base = `${token.startsWith('EAA') ? 'https://graph.facebook.com' : 'https://graph.instagram.com'}/v22.0`;

  const get = async (pathAndQuery: string): Promise<{ data?: any; error?: string; code?: number }> => {
    try {
      const res = await doFetch(`${base}${pathAndQuery}`, { headers: { Authorization: `Bearer ${token}` } });
      const json: any = await res.json();
      if (!res.ok) return { error: json?.error?.message || `HTTP ${res.status}`, code: json?.error?.code };
      return { data: json };
    } catch (err: any) {
      return { error: err.message };
    }
  };
  const range = `since=${since}&until=${until}`;

  const [account, mediaList, probe] = await Promise.all([
    get(`/${userId}?fields=id,username,name,followers_count,follows_count,media_count`),
    get(`/${userId}/media?fields=id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count&limit=50`),
    get(`/${userId}/insights?metric=reach&period=day&metric_type=total_value&${range}`)
  ]);

  const media: any[] = (mediaList.data?.data || []).map((m: any) => ({
    id: m.id,
    caption: String(m.caption || '').slice(0, 140),
    type: m.media_type,
    productType: m.media_product_type,
    permalink: m.permalink,
    timestamp: m.timestamp,
    likes: m.like_count ?? 0,
    comments: m.comments_count ?? 0,
    insights: null
  }));

  const result: any = {
    ok: true,
    fetchedAt: new Date(options.now ?? Date.now()).toISOString(),
    days,
    account: account.data || null,
    accountError: account.error || null,
    media,
    mediaError: mediaList.error || null,
    insightsAvailable: !probe.error,
    insightsError: probe.error || null,
    totals: {},
    series: {},
    demographics: {},
    metricErrors: {}
  };
  if (probe.error) return result;

  const totalOf = (payload: any): number | null => {
    const value = payload?.data?.[0]?.total_value?.value;
    return typeof value === 'number' ? value : null;
  };
  const seriesOf = (payload: any): Array<{ date: string; value: number }> =>
    (payload?.data?.[0]?.values || []).map((v: any) => ({
      date: String(v.end_time || '').slice(0, 10),
      value: Number(v.value) || 0
    }));
  const breakdownOf = (payload: any): Array<{ key: string; value: number }> =>
    (payload?.data?.[0]?.total_value?.breakdowns?.[0]?.results || [])
      .map((r: any) => ({ key: (r.dimension_values || []).join(' '), value: Number(r.value) || 0 }))
      .sort((a: any, b: any) => b.value - a.value);

  const tasks: Array<Promise<void>> = [];
  for (const metric of ACCOUNT_METRICS) {
    tasks.push(
      (metric === 'reach' ? Promise.resolve(probe) : get(`/${userId}/insights?metric=${metric}&period=day&metric_type=total_value&${range}`)).then(r => {
        if (r.error) result.metricErrors[metric] = r.error;
        else result.totals[metric] = totalOf(r.data);
      })
    );
  }
  tasks.push(
    get(`/${userId}/insights?metric=follows_and_unfollows&period=day&metric_type=total_value&breakdown=follow_type&${range}`).then(r => {
      if (r.error) {
        result.metricErrors.follows_and_unfollows = r.error;
        return;
      }
      for (const row of breakdownOf(r.data)) {
        if (/^FOLLOWER$/i.test(row.key)) result.totals.follows = row.value;
        if (/NON_FOLLOWER|UNFOLLOW/i.test(row.key)) result.totals.unfollows = row.value;
      }
    })
  );
  for (const metric of ['reach', 'follower_count']) {
    tasks.push(
      get(`/${userId}/insights?metric=${metric}&period=day&${range}`).then(r => {
        if (r.error) result.metricErrors[`${metric}_daily`] = r.error;
        else result.series[metric] = seriesOf(r.data);
      })
    );
  }
  for (const dimension of ['country', 'age', 'gender']) {
    tasks.push(
      get(`/${userId}/insights?metric=follower_demographics&period=lifetime&metric_type=total_value&breakdown=${dimension}`).then(r => {
        if (r.error) result.metricErrors[`demographics_${dimension}`] = r.error;
        else result.demographics[dimension] = breakdownOf(r.data);
      })
    );
  }
  for (const item of media.slice(0, MEDIA_INSIGHTS_LIMIT)) {
    tasks.push(
      get(`/${item.id}/insights?metric=${MEDIA_METRICS}`).then(r => {
        if (r.error) return;
        item.insights = {};
        for (const entry of r.data?.data || []) item.insights[entry.name] = Number(entry.values?.[0]?.value) || 0;
      })
    );
  }
  await Promise.all(tasks);
  return result;
}
