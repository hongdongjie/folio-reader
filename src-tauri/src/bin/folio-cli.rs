use folio_reader_lib::cli::{execute_cli_command, parse_cli_args, EXIT_OK};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = match parse_cli_args(&args) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("{}", err.message);
            std::process::exit(err.exit_code);
        }
    };

    match execute_cli_command(cmd) {
        Ok(output) => {
            if !output.is_empty() {
                println!("{output}");
            }
            std::process::exit(EXIT_OK);
        }
        Err(err) => {
            eprintln!("{}", err.message);
            std::process::exit(err.exit_code);
        }
    }
}
