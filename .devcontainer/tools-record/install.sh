#!/bin/sh
# The devcontainer CLI runs this as root, after the features of installsAfter, with the build option as BUILD.
exec /opt/digio/tools/tools.sh apply --prefix /usr/local --sources feature --record /opt/digio/tools/installed.tsv --build "$BUILD"
