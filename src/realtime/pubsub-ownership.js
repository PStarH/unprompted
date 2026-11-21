const repair = message => Object.assign(new Error(message), { code: 'REALTIME_SETUP_REQUIRED' });

/** A 409 or a remembered local flag is not proof of remote resource ownership. */
export async function ensureOwnedPubsubResource({ api, path, body, owner, kind, topic = null }) {
  const check = resource => {
    if (resource?.labels?.unprompted_owner !== owner) {
      throw repair(`Existing Pub/Sub ${kind} is not owned by this workspace; left unchanged. Choose a different Cloud project or resolve the name collision in the Cloud console, then retry.`);
    }
    if (topic && resource.topic !== topic) {
      throw repair('Existing Pub/Sub subscription points at a different topic; left unchanged. Repair the name collision in the Cloud console or choose another project, then retry.');
    }
    return resource;
  };
  try { return check(await api('GET', path)); }
  catch (error) { if (error.status !== 404) throw error; }
  try {
    await api('PUT', path, body);
    // A successful create with our explicit labels is trusted. Existing or
    // concurrently-created resources require an independent ownership read.
    return body;
  } catch (error) {
    if (error.status !== 409) throw error;
    return check(await api('GET', path));
  }
}
