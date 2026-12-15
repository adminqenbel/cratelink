FROM clamav/clamav:1.4

USER root
RUN apk add --no-cache python3 file
WORKDIR /opt/filelink
COPY lib/file-formats.json lib/file-formats.json
COPY scanner/format_policy.py scanner/server.py scanner/clamd.conf scanner/start.sh scanner/
USER clamav

ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=6s --start-period=60s CMD python3 -c 'import os, urllib.request; urllib.request.urlopen("http://127.0.0.1:" + os.environ["PORT"] + "/health", timeout=5).close()'
ENTRYPOINT ["/bin/sh", "/opt/filelink/scanner/start.sh"]
