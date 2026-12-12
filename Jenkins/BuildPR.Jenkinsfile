// Declarative Pipeline for building Node.js application and running SonarQube analysis for a Pull Request.
pipeline {
    // Defines the execution environment. Using 'agent any' to ensure an agent is available.
    agent any

    // Environment variables that hold PR details, provided by Jenkins Multibranch setup.
    environment {
        // FIX: Environment variables must be quoted or wrapped in a function call.
        // We quote the 'env.CHANGE_ID' reference to fix the compilation error.
        PR_KEY = "${env.CHANGE_ID}"
        PR_BRANCH = "${env.CHANGE_BRANCH}"
        PR_BASE = "${env.CHANGE_TARGET}"
    }

    stages {
        // Stage 1: Checkout the code (Relies on the initial SCM checkout done by Jenkins)
        stage('Source Checkout') {
            steps {
                echo "Workspace already populated by the initial SCM checkout. Proceeding."
            }
        }

        // Stage 2: Setup Node.js, install pnpm, and install required tools (curl, unzip).
        // Versions must track package.json (`engines.node`, `packageManager`) and the
        // native-module deps must match .github/workflows/* — canvas/sharp/bcrypt are
        // compiled during install and `pnpm install` fails without them.
        stage('Setup Environment and Tools') {
            steps {
                sh '''
                    echo "Ensuring required utilities and Node.js are installed..."
                    sudo apt-get update
                    sudo apt-get install -y curl unzip

                    # 1. Install Node.js v22 (package.json requires >=22.12.0 <23.0.0)
                    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
                    sudo apt-get install -y nodejs
                    echo "Node.js version: \$(node -v)"

                    # 2. Native build deps for canvas / sharp / bcrypt
                    sudo apt-get install -y libcairo2-dev libjpeg-dev libpango1.0-dev \\
                        libgif-dev build-essential g++ libpixman-1-dev

                    # 3. Install pnpm globally (must match package.json packageManager)
                    npm install -g pnpm@10.34.4
                    echo "pnpm version: \$(pnpm -v)"
                '''
            }
        }

        // Stage 3: Install dependencies and build the application
        stage('Install and Build') {
            environment {
                // The frontend production build bakes this origin into CSP connect-src
                // and refuses to run without it (apps/frontend/next.config.ts). Same
                // placeholder as .github/workflows/build.yml, scoped to this stage so a
                // clean agent needs no controller-level variable.
                NEXT_PUBLIC_BACKEND_URL = 'http://localhost:3000'
            }
            steps {
                sh 'pnpm install'
                sh 'pnpm run build'
            }
        }

        // Stage 4: Run SonarQube PR analysis: Install scanner locally, get version, and execute.
        stage('SonarQube Pull Request Analysis') {
            steps {
                script {
                    // 1. Get the short 8-character commit SHA for project versioning
                    def commitShaShort = sh(returnStdout: true, script: 'git rev-parse --short=8 HEAD').trim()
                    echo "Commit SHA (short) is: ${commitShaShort}"
                    
                    // --- 2. MANUALLY INSTALL THE SONAR SCANNER CLI LOCALLY ---
                    sh """
                        echo "Manually downloading and installing Sonar Scanner CLI..."
                        curl -sS -o sonar-scanner.zip \
                        "https://binaries.sonarsource.com/Distribution/sonar-scanner-cli/sonar-scanner-cli-7.0.2.4839.zip"
                        unzip -o -q sonar-scanner.zip -d .
                    """

                    // 3. Find the extracted directory name and capture the full absolute executable path.
                    def scannerBinPath = sh(
                        returnStdout: true,
                        script: '''
                            SCANNER_DIR=$(find . -maxdepth 1 -type d -name "sonar-scanner*" | head -n 1)
                            # Get the full absolute path to the executable file
                            echo \$(pwd)/\${SCANNER_DIR}/bin/sonar-scanner
                        '''
                    ).trim()
                    
                    echo "Scanner executable path captured: ${scannerBinPath}"
                    
                    // 4. Use withSonarQubeEnv to set up the secure variables (HOST and TOKEN)
                    withSonarQubeEnv(installationName: 'SonarQube-Server') {
                        // 5. Execute the scanner using the Groovy variable directly with PR parameters.
                        sh """
                            echo "Starting SonarQube Pull Request Analysis for PR #${PR_KEY}"
                            
                            '${scannerBinPath}' \\
                                -Dsonar.projectVersion=${commitShaShort} \\
                                -Dsonar.sources=. \\
                                -Dsonar.pullrequest.key=${PR_KEY} \\
                                -Dsonar.pullrequest.branch=${PR_BRANCH} \\
                                -Dsonar.pullrequest.base=${PR_BASE}
                                
                            # SONAR_HOST_URL and SONAR_TOKEN are automatically passed as environment variables
                            # by the withSonarQubeEnv block.
                        """
                    }
                }
            }
        }
    }
}
