FROM python:3.13-slim

# requirements.txt pins every package and its hash. To upgrade, change the
# version in requirements.in and run the command at the top of requirements.txt.
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --only-binary :all: --require-hashes -r /tmp/requirements.txt \
    && useradd --create-home app
COPY --chmod=755 entrypoint.sh /usr/local/bin/entrypoint
USER app
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/entrypoint"]
