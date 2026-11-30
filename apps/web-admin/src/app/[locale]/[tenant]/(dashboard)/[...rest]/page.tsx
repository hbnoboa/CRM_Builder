import { notFound } from 'next/navigation';

/**
 * Endereco que nao existe dentro da empresa: mostra a pagina "nao encontrada" com a barra
 * lateral. Sem isto o Next montava a pagina padrao fora do <html> e a tela ficava em branco.
 */
export default function UnknownPage() {
  notFound();
}
