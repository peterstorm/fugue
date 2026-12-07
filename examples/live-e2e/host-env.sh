# host-env.sh: sourced by run-host.sh and provision-delegation.sh. Exports the
# host's identity configuration as the kit provisioned it, none of it secret:
#
#   AGENT_CLIENT_MAP, AGENT_CLIENT_SCOPES        the agents and their capabilities (realm.json)
#   ENTRA_TENANT_ID, ENTRA_IDENTITY_MODEL,
#   ENTRA_AGENT_IDENTITIES, ENTRA_AGENT_BLUEPRINTS  the directory (tenant.json)
#   DELEGATED_CLIENT_APPS, DELEGATED_SCOPE,
#   CAPABILITY_AUTHORITY                         the delegation (tenant.json .delegation)
#
# These are exactly what fugue-onboard-agent reads, so the kit onboards an
# agent for the configuration the host then boots with. run-host.sh adds the
# secrets (the agents' realm credentials, the custody keys) itself.
#
# Needs: E2E_STATE. Env: E2E_IDENTITY_MODEL (app-registration, the default, or
#   agent-id), E2E_DELEGATION (on, the default, or off), E2E_AGENT_CLIENT_MAP,
#   E2E_AGENT_CLIENT_SCOPES, E2E_AGENT_IDENTITIES, E2E_AGENT_BLUEPRINTS (each
#   replaces the value derived here, for the negative controls).
# Provides: HOST_ENV_DELEGATING (true when the delegation keys were exported).

host_env() {
  local realm_json="$E2E_STATE/realm.json" tenant_json="$E2E_STATE/tenant.json"
  local default_map='{"e2e-sites":"fugue-e2e-agent-sites","e2e-mail":"fugue-e2e-agent-mail","e2e-dynamics":"fugue-e2e-agent-dynamics","e2e-dynamics-review":"fugue-e2e-agent-dynamics","e2e-sites-review":"fugue-e2e-agent-sites"}'
  AGENT_CLIENT_MAP="${E2E_AGENT_CLIENT_MAP:-$default_map}"
  AGENT_CLIENT_SCOPES="${E2E_AGENT_CLIENT_SCOPES:-$(jq -c '.agents | map_values(.scopes)' "$realm_json")}"
  export AGENT_CLIENT_MAP AGENT_CLIENT_SCOPES
  # The kit sets these itself: values inherited from the caller's shell would
  # describe another configuration.
  unset ENTRA_TENANT_ID ENTRA_IDENTITY_MODEL ENTRA_AGENT_IDENTITIES ENTRA_AGENT_BLUEPRINTS
  unset DELEGATED_CLIENT_APPS DELEGATED_SCOPE CAPABILITY_AUTHORITY
  HOST_ENV_DELEGATING=false
  [ -s "$tenant_json" ] || return 0

  ENTRA_TENANT_ID="$(jq -r .tenantId "$tenant_json")"
  export ENTRA_TENANT_ID
  case "${E2E_IDENTITY_MODEL:-app-registration}" in
    agent-id)
      [ "$(jq -r '.agentId != null' "$tenant_json")" = true ] || { echo "E2E_IDENTITY_MODEL=agent-id needs provision-agent-id.sh first" >&2; return 1; }
      export ENTRA_IDENTITY_MODEL=agent-id
      # Each agent client's own blueprint: the host refuses a shared one.
      ENTRA_AGENT_BLUEPRINTS="${E2E_AGENT_BLUEPRINTS:-$(jq -c '.agentId.agents | map_values(.blueprint.appId)' "$tenant_json")}"
      ENTRA_AGENT_IDENTITIES="${E2E_AGENT_IDENTITIES:-$(jq -c '.agentId.agents | map_values(.appId)' "$tenant_json")}"
      export ENTRA_AGENT_BLUEPRINTS ENTRA_AGENT_IDENTITIES ;;
    app-registration)
      export ENTRA_IDENTITY_MODEL=app-registration
      ENTRA_AGENT_IDENTITIES="${E2E_AGENT_IDENTITIES:-$(jq -c '.agents | map_values(.appId)' "$tenant_json")}"
      export ENTRA_AGENT_IDENTITIES ;;
    *) echo "E2E_IDENTITY_MODEL must be app-registration or agent-id" >&2; return 1 ;;
  esac

  # E2E_DELEGATION=off keeps app mode (the code catalog) even when .delegation is provisioned.
  if [ "${E2E_DELEGATION:-on}" != off ] && [ "$(jq -r '.delegation != null' "$tenant_json")" = true ]; then
    DELEGATED_CLIENT_APPS="$(jq -r '.delegation.clientApps | join(",")' "$tenant_json")"
    DELEGATED_SCOPE="$(jq -r .delegation.scope "$tenant_json")"
    # Each delegating agent's capability, delegated with exactly its permissions;
    # every other capability keeps the catalog's app mode (ADR-0108).
    CAPABILITY_AUTHORITY="$(jq -c '.delegation.agents // {} | [.[] | {key: .capability, value: {authority: "delegated", permissions}}] | from_entries' "$tenant_json")"
    export DELEGATED_CLIENT_APPS DELEGATED_SCOPE CAPABILITY_AUTHORITY
    HOST_ENV_DELEGATING=true
  fi
}
