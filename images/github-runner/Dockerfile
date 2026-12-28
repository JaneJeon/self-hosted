# What a job on Jane's own GitHub runners starts in. The runners are in the home
# repository, in charts/github-runners.
FROM ghcr.io/actions/actions-runner:2.339.1

# A job isn't root, so it can't install these itself. Go's race detector needs
# the C compiler. Everything else a workflow downloads.
USER root
RUN apt-get update \
    && apt-get install --yes --no-install-recommends gcc libc6-dev make \
    && rm -rf /var/lib/apt/lists/*

# GitHub's ready-made Pythons only find their own files in this folder.
RUN install --directory --owner runner --group runner /opt/hostedtoolcache
ENV AGENT_TOOLSDIRECTORY=/opt/hostedtoolcache

USER runner
