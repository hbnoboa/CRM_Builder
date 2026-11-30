/**
 * Endereco fora de qualquer idioma (o layout raiz nao monta <html>; o de idioma monta).
 * Os enderecos dentro da empresa caem na pagina "nao encontrada" da area logada.
 */
export default function RootNotFound() {
  return (
    <html lang="pt-BR">
      <body style={{ display: 'flex', minHeight: '100vh', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif', margin: 0 }}>
        <div style={{ textAlign: 'center', padding: 16 }}>
          <h1 style={{ fontSize: 20, marginBottom: 8 }}>Página não encontrada</h1>
          <p style={{ color: '#64748b', marginBottom: 16 }}>O endereço não existe ou mudou.</p>
          <a href="/" style={{ color: '#ea580c' }}>Voltar ao início</a>
        </div>
      </body>
    </html>
  );
}
