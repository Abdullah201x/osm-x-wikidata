FROM python:3.15-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8010 \
    OSMWD_DATA_DIR=/app/data \
    OSMWD_FEEDBACK_DB=/app/feedback/feedback.db

WORKDIR /app

RUN groupadd -r appuser && useradd -r -g appuser appuser

# Install requirements
COPY backend/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Copy backend code and only the datasets the API serves (not the 8.9 MB sa.json)
COPY backend/app ./app
COPY data/summary.json data/reverse_*.json ./data/

# Mount point of the reports volume; a new named volume takes over this ownership
RUN mkdir feedback && chown -R appuser:appuser /app

USER appuser

COPY backend/healthcheck.sh /app/healthcheck.sh

# Last layers, so a new commit does not invalidate the cached ones above
ARG REVISION=unknown
ENV OSMWD_REVISION=$REVISION

EXPOSE 8010

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["bash", "/app/healthcheck.sh"]

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8010", "--proxy-headers", "--forwarded-allow-ips=*"]

