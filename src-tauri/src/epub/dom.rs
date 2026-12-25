use quick_xml::escape::unescape_with;
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

#[derive(Debug, Clone)]
pub struct ElementData {
    pub local_name: String,
    pub attrs: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub enum NodeKind {
    Document,
    Element(ElementData),
    Text(String),
}

#[derive(Debug, Clone)]
pub struct DomNode {
    pub kind: NodeKind,
    pub parent: Option<usize>,
    pub children: Vec<usize>,
}

#[derive(Debug, Clone)]
pub struct HtmlDoc {
    pub nodes: Vec<DomNode>,
    pub root: usize,
}

const VOID_ELEMENTS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

fn is_void_element(local_name: &str) -> bool {
    VOID_ELEMENTS.contains(&local_name)
}

pub fn local_name_of(raw_name: &[u8]) -> String {
    let s = String::from_utf8_lossy(raw_name);
    let local = match s.rsplit_once(':') {
        Some((_, after)) => after,
        None => s.as_ref(),
    };
    local.to_ascii_lowercase()
}

pub fn resolve_html_entity(entity: &str) -> Option<&'static str> {
    match entity {
        "amp" => Some("&"),
        "lt" => Some("<"),
        "gt" => Some(">"),
        "quot" => Some("\""),
        "apos" => Some("'"),
        "nbsp" => Some("\u{00a0}"),
        "ensp" => Some("\u{2002}"),
        "emsp" => Some("\u{2003}"),
        "thinsp" => Some("\u{2009}"),
        "mdash" => Some("\u{2014}"),
        "ndash" => Some("\u{2013}"),
        "hellip" => Some("\u{2026}"),
        "ldquo" => Some("\u{201c}"),
        "rdquo" => Some("\u{201d}"),
        "lsquo" => Some("\u{2018}"),
        "rsquo" => Some("\u{2019}"),
        "laquo" => Some("\u{00ab}"),
        "raquo" => Some("\u{00bb}"),
        "middot" => Some("\u{00b7}"),
        "bull" => Some("\u{2022}"),
        "copy" => Some("\u{00a9}"),
        "reg" => Some("\u{00ae}"),
        "trade" => Some("\u{2122}"),
        "times" => Some("\u{00d7}"),
        "divide" => Some("\u{00f7}"),
        "plusmn" => Some("\u{00b1}"),
        "deg" => Some("\u{00b0}"),
        "sect" => Some("\u{00a7}"),
        "para" => Some("\u{00b6}"),
        "shy" => Some(""),
        _ => None,
    }
}

pub fn unescape_html_text(raw: &str) -> String {
    match unescape_with(raw, resolve_html_entity) {
        Ok(cow) => cow.into_owned(),
        Err(_) => raw.to_string(),
    }
}

fn parse_attrs(start: &BytesStart<'_>) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    for attr_res in start.html_attributes() {
        let Ok(attr) = attr_res else { continue };
        let key = String::from_utf8_lossy(attr.key.as_ref()).to_ascii_lowercase();
        let raw_val = String::from_utf8_lossy(attr.value.as_ref());
        let val = unescape_html_text(&raw_val);
        attrs.push((key, val));
    }
    attrs
}

impl HtmlDoc {
    pub fn parse(input: &str) -> Self {
        let mut nodes = vec![DomNode {
            kind: NodeKind::Document,
            parent: None,
            children: Vec::new(),
        }];
        let mut stack: Vec<usize> = vec![0];

        let mut reader = Reader::from_str(input);
        reader.config_mut().check_end_names = false;
        reader.config_mut().trim_text(false);

        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) => {
                    let local_name = local_name_of(e.name().as_ref());
                    let attrs = parse_attrs(&e);
                    let parent = *stack.last().unwrap_or(&0);
                    let id = nodes.len();
                    nodes.push(DomNode {
                        kind: NodeKind::Element(ElementData {
                            local_name: local_name.clone(),
                            attrs,
                        }),
                        parent: Some(parent),
                        children: Vec::new(),
                    });
                    nodes[parent].children.push(id);
                    if !is_void_element(&local_name) {
                        stack.push(id);
                    }
                }
                Ok(Event::Empty(e)) => {
                    let local_name = local_name_of(e.name().as_ref());
                    let attrs = parse_attrs(&e);
                    let parent = *stack.last().unwrap_or(&0);
                    let id = nodes.len();
                    nodes.push(DomNode {
                        kind: NodeKind::Element(ElementData { local_name, attrs }),
                        parent: Some(parent),
                        children: Vec::new(),
                    });
                    nodes[parent].children.push(id);
                }
                Ok(Event::End(e)) => {
                    let close_name = local_name_of(e.name().as_ref());
                    if let Some(pos) = stack.iter().rposition(|&nid| {
                        matches!(
                            &nodes[nid].kind,
                            NodeKind::Element(el) if el.local_name == close_name
                        )
                    }) {
                        if pos > 0 {
                            stack.truncate(pos);
                        }
                    }
                }
                Ok(Event::Text(e)) => {
                    let text = match e.unescape_with(resolve_html_entity) {
                        Ok(cow) => cow.into_owned(),
                        Err(_) => {
                            let raw = String::from_utf8_lossy(e.as_ref());
                            unescape_html_text(&raw)
                        }
                    };
                    if !text.is_empty() {
                        let parent = *stack.last().unwrap_or(&0);
                        let id = nodes.len();
                        nodes.push(DomNode {
                            kind: NodeKind::Text(text),
                            parent: Some(parent),
                            children: Vec::new(),
                        });
                        nodes[parent].children.push(id);
                    }
                }
                Ok(Event::CData(e)) => {
                    let text = String::from_utf8_lossy(e.as_ref()).into_owned();
                    if !text.is_empty() {
                        let parent = *stack.last().unwrap_or(&0);
                        let id = nodes.len();
                        nodes.push(DomNode {
                            kind: NodeKind::Text(text),
                            parent: Some(parent),
                            children: Vec::new(),
                        });
                        nodes[parent].children.push(id);
                    }
                }
                Ok(Event::Eof) => break,
                Ok(_) => {}
                Err(_) => break,
            }
        }

        Self { nodes, root: 0 }
    }

    pub fn element(&self, node_id: usize) -> Option<&ElementData> {
        match self.nodes.get(node_id)?.kind {
            NodeKind::Element(ref el) => Some(el),
            _ => None,
        }
    }

    pub fn get_attr(&self, node_id: usize, name: &str) -> Option<&str> {
        let el = self.element(node_id)?;
        let target = name.to_ascii_lowercase();
        el.attrs
            .iter()
            .find(|(k, _)| k == &target)
            .map(|(_, v)| v.as_str())
    }

    pub fn has_attr(&self, node_id: usize, name: &str) -> bool {
        self.get_attr(node_id, name).is_some()
    }

    /// Compute 1-based XPath identical to Koodo `getElementXPath`, e.g. `/html[1]/body[1]/p[2]`.
    pub fn element_xpath(&self, node_id: usize) -> String {
        let mut parts: Vec<String> = Vec::new();
        let mut current = Some(node_id);
        while let Some(cid) = current {
            if let Some(el) = self.element(cid) {
                let mut index = 1usize;
                if let Some(parent_id) = self.nodes[cid].parent {
                    for &sib in &self.nodes[parent_id].children {
                        if sib == cid {
                            break;
                        }
                        if let Some(sib_el) = self.element(sib) {
                            if sib_el.local_name == el.local_name {
                                index += 1;
                            }
                        }
                    }
                }
                parts.push(format!("{}[{index}]", el.local_name));
            }
            current = self.nodes[cid].parent;
        }
        parts.reverse();
        format!("/{}", parts.join("/"))
    }

    /// Find the first element with matching `id` attribute (or `xml:id`).
    pub fn find_by_id(&self, target_id: &str) -> Option<usize> {
        for (idx, node) in self.nodes.iter().enumerate() {
            if let NodeKind::Element(el) = &node.kind {
                if el
                    .attrs
                    .iter()
                    .any(|(k, v)| (k == "id" || k == "xml:id") && v == target_id)
                {
                    return Some(idx);
                }
            }
        }
        None
    }

    pub fn is_ancestor(&self, ancestor: usize, descendant: usize) -> bool {
        let mut cur = self.nodes.get(descendant).and_then(|n| n.parent);
        while let Some(pid) = cur {
            if pid == ancestor {
                return true;
            }
            cur = self.nodes.get(pid).and_then(|n| n.parent);
        }
        false
    }

    /// Collect all nodes in pre-order traversal and return `rank[node_id] = order_index`.
    pub fn pre_order_ranks(&self) -> Vec<usize> {
        let mut ranks = vec![0usize; self.nodes.len()];
        let mut counter = 0usize;
        self.fill_ranks(self.root, &mut counter, &mut ranks);
        ranks
    }

    fn fill_ranks(&self, node_id: usize, counter: &mut usize, ranks: &mut [usize]) {
        ranks[node_id] = *counter;
        *counter += 1;
        for &child in &self.nodes[node_id].children {
            self.fill_ranks(child, counter, ranks);
        }
    }

    /// Collect all plain text under `node_id`.
    pub fn collect_text(&self, node_id: usize) -> String {
        let mut out = String::new();
        self.collect_text_rec(node_id, &mut out);
        out
    }

    fn collect_text_rec(&self, node_id: usize, out: &mut String) {
        match &self.nodes[node_id].kind {
            NodeKind::Text(t) => out.push_str(t),
            NodeKind::Element(el) if el.local_name == "br" => out.push('\n'),
            _ => {
                for &child in &self.nodes[node_id].children {
                    self.collect_text_rec(child, out);
                }
            }
        }
    }
}
