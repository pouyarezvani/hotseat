#!/bin/sh
# Stands in for /usr/bin/security while the tests run: nothing is ever found,
# and nothing is ever stored. A test that sets HOTSEAT_TEST_KEYCHAIN to a
# folder gets a keychain kept in that folder instead, one file per item.
if [ -z "${HOTSEAT_TEST_KEYCHAIN:-}" ]; then
	case "$1" in
		find-generic-password | delete-generic-password) exit 44 ;;
	esac
	cat >/dev/null
	exit 1
fi

store="$HOTSEAT_TEST_KEYCHAIN"
command="$1"
shift
case "$command" in
	find-generic-password | delete-generic-password)
		account=""
		service=""
		reveal=false
		while [ $# -gt 0 ]; do
			case "$1" in
				-a) account="$2"; shift 2 ;;
				-s) service="$2"; shift 2 ;;
				-w) reveal=true; shift ;;
				*) shift ;;
			esac
		done
		item="$store/$service/$account"
		[ -f "$item" ] || exit 44
		if [ "$command" = delete-generic-password ]; then
			rm -f "$item"
		elif [ "$reveal" = true ]; then
			cat "$item"
			echo
		fi
		exit 0
		;;
	-i)
		while IFS= read -r line; do
			account="$(printf '%s' "$line" | sed -n 's/.* -a "\([^"]*\)".*/\1/p')"
			service="$(printf '%s' "$line" | sed -n 's/.* -s "\([^"]*\)".*/\1/p')"
			hex="$(printf '%s' "$line" | sed -n 's/.* -X \([0-9a-fA-F]*\).*/\1/p')"
			[ -n "$account" ] && [ -n "$service" ] && [ -n "$hex" ] || exit 1
			mkdir -p "$store/$service"
			printf '%s' "$hex" | xxd -r -p >"$store/$service/$account"
		done
		exit 0
		;;
esac
cat >/dev/null
exit 1
