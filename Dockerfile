FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8080 \
    MATCHERING_JOB_DIR=/tmp/matchering-jobs

RUN apt-get update \
    && apt-get install -y --no-install-recommends libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt requirements-cloudflare.txt ./
RUN pip install --no-cache-dir -r requirements-cloudflare.txt

COPY matchering ./matchering
COPY cloudflare_api ./cloudflare_api

EXPOSE 8080
CMD ["uvicorn", "cloudflare_api.server:app", "--host", "0.0.0.0", "--port", "8080"]
