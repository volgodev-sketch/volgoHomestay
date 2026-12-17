# Python + Celery + Redis Auto-Sync

Runs `GET /api/cron/sync` every **60 seconds** using Celery Beat + Redis.

## Setup
```bash
cd celery_sync
pip install -r requirements.txt
```

## Run (in 2 terminals, with Redis running)
```bash
# Terminal 1: Celery worker
celery -A celery_sync.tasks worker --loglevel=info

# Terminal 2: Celery beat scheduler (every 60s)
celery -A celery_sync.tasks beat --loglevel=info
```

## Environment Variables
- `REDIS_URL` (default: `redis://localhost:6379/0`)
- `SITE_URL` (default: `https://volgo-stays.com`)
- `CRON_SECRET` (must match Vercel `CRON_SECRET`)
