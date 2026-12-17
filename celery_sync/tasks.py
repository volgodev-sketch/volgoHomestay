import os
import requests
from celery import Celery

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
SITE_URL = os.getenv("SITE_URL", "https://volgo-stays.com").rstrip("/")
CRON_SECRET = os.getenv("CRON_SECRET", "volgo-cron-secret-123")

app = Celery("volgo_ical_sync", broker=REDIS_URL, backend=REDIS_URL)

app.conf.beat_schedule = {
    "sync-all-icals-every-minute": {
        "task": "celery_sync.tasks.sync_all_icals",
        "schedule": 60.0,
    },
}
app.conf.timezone = "Asia/Kolkata"


@app.task(bind=True, max_retries=3, default_retry_delay=10)
def sync_all_icals(self):
    url = f"{SITE_URL}/api/cron/sync"
    headers = {"Authorization": f"Bearer {CRON_SECRET}"}
    try:
        res = requests.get(url, headers=headers, timeout=20)
        res.raise_for_status()
        return res.json()
    except Exception as exc:
        raise self.retry(exc=exc)
