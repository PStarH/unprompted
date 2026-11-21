/** Ordered shutdown of one workspace. The server retains the idempotence promise. */
export async function shutdownWorkspace({ simulation, monitoring, githubWebhooks, sseHub,
  googleOAuth, deviceOAuth, codeOAuth, microsoftOAuth, mcpOAuth, sweepTimer, beginShutdown,
  mcp, durableRuntime, server, activeHttpHandlers, engine, closeRetiredWorkspaceStores, store }, exitCode = 0) {
  simulation.stop();
  monitoring.stop();
  const webhooksStopped = githubWebhooks?.stop();
  sseHub.close();
  googleOAuth.cancel('shutdown');
  deviceOAuth.close();
  codeOAuth.close();
  microsoftOAuth.close();
  mcpOAuth.close();
  clearInterval(sweepTimer);
  beginShutdown();
  await mcp.close();
  await durableRuntime?.close();
  const closed = new Promise(resolve => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
  await Promise.allSettled([monitoring.whenIdle(), closed, webhooksStopped]);
  while (activeHttpHandlers.size) await Promise.allSettled([...activeHttpHandlers]);
  // A sync can ingest new work while it settles. Drain the engine after that
  // pass completes so no late reasoning task can write after the state closes.
  await engine.whenSettled();
  // Shutdown owns every store, including retired candidates that previously
  // failed to close. Report unresolved handles instead of hiding them.
  const unresolvedStores = closeRetiredWorkspaceStores();
  try { store.close(); }
  catch (error) { unresolvedStores.push({ store, error }); }
  if (unresolvedStores.length) {
    console.error(`Shutdown could not close ${unresolvedStores.length} workspace store(s): ${unresolvedStores.map(entry => entry.error?.message || 'unknown error').join('; ')}`);
    process.exitCode = exitCode || 1;
  } else process.exitCode = exitCode;
}

export function installShutdownSignals(shutdown, target = process) {
  let signals = 0;
  const onSignal = () => {
    if (++signals > 1) {
      console.error('Shutdown is still waiting for in-flight work; forcing exit. Unresolved external outcomes will be reconciled on the next start.');
      target.exit(1);
    } else void shutdown(0);
  };
  target.on('SIGINT', onSignal);
  target.on('SIGTERM', onSignal);
  return () => { target.removeListener('SIGINT', onSignal); target.removeListener('SIGTERM', onSignal); };
}
